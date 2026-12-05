// End-to-end check of Notes (web/ + server/) in headless Chromium with a fake microphone.
// It starts the whole stack itself: a stub TMF login (Supabase /auth/v1/user), stub ElevenLabs (batch Scribe
// and single-use tokens), a stub Cortex runner, the real API (server/server.mjs) and a static server that
// proxies api/ like Caddy does. The browser's live WebSocket to ElevenLabs is answered by Playwright.
//
//   npm i --no-save playwright && node tests/pwa-e2e.mjs
//
// Optional env: SPEECH_WAV (audio fed to the fake mic), CHROME_PATH (Chromium executable), OUT (screenshot folder).
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const OUT = process.env.OUT ?? 'artifacts/notes-pwa';
const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const SERVER = fileURLToPath(new URL('../server/server.mjs', import.meta.url));
mkdirSync(OUT, { recursive: true });

// ---------- stack ----------
const listen = (handler) => new Promise((ok) => { const s = createServer(handler).listen(0, '127.0.0.1', () => ok(s)); });
const USERS = { 'tok-victor': 'victor.ramirez@themindfactory.es', 'tok-laura': 'laura.garcia@themindfactory.es' };
const login = await listen((req, res) => {
  const email = USERS[(req.headers.authorization ?? '').replace('Bearer ', '')];
  res.writeHead(email ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(email ? { email } : {}));
});
// ElevenLabs stub: single-use tokens, and batch Scribe with two speakers. A file named "broken" fails.
const w = (text, start, speaker_id, type = 'word') => ({ text, start, end: start + 0.4, type, speaker_id });
let scribeFails = false;
let scribeHold = null; // a promise: Scribe answers only when the test lets it
const xi = await listen(async (req, res) => {
  for await (const _ of req); // drain the upload
  if (scribeHold && req.url.endsWith('speech-to-text')) await scribeHold;
  res.writeHead(scribeFails && req.url.endsWith('speech-to-text') ? 422 : 200, { 'content-type': 'application/json' });
  if (req.url.endsWith('realtime_scribe')) return res.end('{"token":"single-use"}');
  if (scribeFails) return res.end('{"detail":{"message":"Audio could not be decoded (mock)."}}');
  res.end(JSON.stringify({
    text: 'Buenos días, equipo. Yo soy Víctor. Hoy revisamos el lanzamiento de Notes. Soy Laura. Perfecto, yo lo despliego el viernes.', language_code: 'spa',
    words: [w('Buenos días, equipo. Yo soy Víctor.', 0.2, 'speaker_0'), w(' ', 1.2, 'speaker_0', 'spacing'), w('Hoy revisamos el lanzamiento de Notes.', 1.4, 'speaker_0'), w('Soy Laura. Perfecto, yo lo despliego el viernes.', 3.1, 'speaker_1')],
  }));
});
// Cortex runner stub: notes in fenced JSON. Live turns say "so far"; the final one adds a decision and a task.
const turns = []; // live (true) or final (false), by turn
const cortex = await listen(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  res.writeHead(200, { 'content-type': 'application/json' });
  if (req.method === 'POST') { turns.push(/still in progress/.test(JSON.parse(body).input)); return res.end(JSON.stringify({ turnId: String(turns.length) })); }
  const live = turns[Number(req.url.split('/').pop()) - 1];
  const notes = {
    title: 'Lanzamiento de Notes',
    summary: live ? 'El equipo empieza a revisar el lanzamiento de Notes.' : 'El equipo revisó el lanzamiento de Notes y acordó desplegarlo el viernes. Víctor se encarga del despliegue.',
    keyPoints: live ? ['Revisión del lanzamiento de Notes'] : ['Revisión del lanzamiento de Notes', 'El despliegue será el viernes'],
    decisions: live ? [] : [{ text: 'Desplegar Notes el viernes', quote: 'Perfecto, yo lo despliego el viernes.' }],
    tasks: [{ title: 'Desplegar Notes en el servidor interno', owner: 'Víctor', due: live ? null : '2026-12-11', quote: 'yo lo despliego el viernes' }],
  };
  res.end(JSON.stringify({ status: 'done', doneAt: Date.now(), content: '```json\n' + JSON.stringify(notes) + '\n```' }));
});
const data = mkdtempSync(join(tmpdir(), 'notes-e2e-'));
const apiPort = 32000 + Math.floor(Math.random() * 1000);
const ENV = {
  ...process.env, PORT: String(apiPort), DATA_DIR: data, SUPABASE_URL: `http://127.0.0.1:${login.address().port}`, SUPABASE_ANON_KEY: 'anon',
  ELEVENLABS_API_KEY: 'mock', ELEVENLABS_BASE: `http://127.0.0.1:${xi.address().port}/v1`,
  CORTEX_URL: `http://127.0.0.1:${cortex.address().port}`, CORTEX_RUNNER_TOKEN: 'mock', CORTEX_POLL_MS: '300', LIVE_NOTES_MS: '2500',
};
const api = spawn(process.execPath, [SERVER], { env: ENV, stdio: 'inherit' });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2' };
const web = await listen((req, res) => {
  if (req.url.startsWith('/api/')) return req.pipe(request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }));
  const path = new URL(req.url, 'http://x').pathname.replace(/^\/$/, '/index.html');
  try { const b = readFileSync(join(WEB, path)); res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }); res.end(b); }
  catch { res.writeHead(404); res.end(); }
});
const BASE = `http://127.0.0.1:${web.address().port}/`;
for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${apiPort}/api/me`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
// Notes opens in Spanish; these checks read the English texts unless a context asks for 'es'.
const signIn = async (context, token, lang = 'en') => {
  if (lang === 'en') await context.addInitScript(() => { if (!localStorage.getItem('notes.lang')) localStorage.setItem('notes.lang', '"en"'); });
  await context.addCookies([{ name: 'tmfint_access_token', value: token, domain: '127.0.0.1', path: '/' }]);
};
const unread = (p) => p.evaluate(() => { const b = document.querySelector('#bell-badge'); return b.hidden ? 0 : Number(b.textContent); });

// ElevenLabs Scribe live, answered in the browser: a line of the script every ~1.5 s of audio, with speakers.
const LINES = [
  { text: 'Buenos días, equipo. Yo soy Víctor.', speaker: 'speaker_0' },
  { text: 'Hoy revisamos el lanzamiento de Notes.', speaker: 'speaker_0' },
  { text: 'Soy Laura. Perfecto, yo lo despliego el viernes.', speaker: 'speaker_1' },
];
const liveScribe = (ws) => {
  let chunks = 0, seg = 0;
  assert.match(ws.url(), /model_id=scribe_v3_live.*diarize=true.*token=single-use/);
  ws.send(JSON.stringify({ message_type: 'session_started', session_id: 'mock' }));
  ws.onMessage((m) => {
    const d = JSON.parse(m);
    if (d.message_type !== 'input_audio_chunk' || !d.audio_base_64 || d.sample_rate !== 16000) return;
    chunks++;
    const line = LINES[seg];
    if (!line) return;
    if (chunks % 15 === 7) ws.send(JSON.stringify({ message_type: 'partial_transcript', text: line.text.split(' ').slice(0, 2).join(' ') }));
    if (chunks % 15 === 0) {
      ws.send(JSON.stringify({ message_type: 'committed_transcript', text: line.text, segment_index: seg }));
      ws.send(JSON.stringify({ message_type: 'diarized_transcript', segment_index: seg, text: line.text, words: [{ text: line.text, start: seg * 1.5, end: seg * 1.5 + 1, type: 'word', speaker_id: line.speaker }] }));
      seg++;
    }
  });
};

const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
if (process.env.SPEECH_WAV) args.push(`--use-file-for-fake-audio-capture=${process.env.SPEECH_WAV}`);
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args });
const results = [];
const errors = [];
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }); console.log('ok  ', name); }
  catch (e) {
    results.push({ name, ok: false, error: e.message }); console.log('FAIL', name, '-', e.message.split('\n').slice(0, 12).join('\n     '));
    for (const p of browser.contexts().flatMap((c) => c.pages())) await p.screenshot({ path: `${OUT}/FAIL-${results.length}-${p.viewportSize()?.width}.png` }).catch(() => {}); // what the page showed
  }
};
const shot = async (page, name) => {
  await page.locator('#view[data-enter]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {}); // let the entry motion end
  return page.screenshot({ path: `${OUT}/${name}.png`, animations: 'disabled' });
};
// A computer shows one screen: the panes scroll inside, never the page (Víctor, 2026-12-05).
const noPageScroll = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1), 'the page scrolls on a computer');
const noOverflow = async (page) => {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth ? '' : `${document.documentElement.scrollWidth} > ${innerWidth} at ${location.hash}: ` + [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > innerWidth - 0.01 && !e.closest('.ambient-wrap')).slice(-6).map((e) => `${e.tagName}#${e.id}.${e.className}=${e.getBoundingClientRect().right}`).join(' | '));
  assert.ok(!wide, `horizontal overflow: ${wide}`);
};
const watchErrors = (p) => { p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => m.type() === 'error' && errors.push(m.text())); };
const startMic = async (p) => {
  await p.click('#record-fab');
  if (await p.locator('#source').isVisible()) await p.getByRole('button', { name: 'Microphone only' }).click();
  await p.locator('#recorder').waitFor();
};

// ---------- phone: Víctor ----------
const phone = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  permissions: ['microphone', 'notifications'],
});
await signIn(phone, 'tok-victor');
await phone.grantPermissions(['microphone', 'notifications'], { origin: BASE.slice(0, -1) }); // random port: grant per origin
await phone.routeWebSocket(/api\.elevenlabs\.io/, liveScribe);
const page = await phone.newPage();
watchErrors(page);
await page.goto(BASE);

await check('first run starts the new tour on the red orb', async () => {
  await page.locator('#tour').waitFor();
  assert.match(await page.textContent('#tour-step'), /^1 of \d$/);
  assert.equal(await page.textContent('#tour-title'), 'Record');
  await page.waitForTimeout(500);
  await shot(page, '01-tour-orb-mobile');
  while ((await page.textContent('#tour-title')) !== 'Notifications') await page.click('#tour-next');
  await page.waitForTimeout(400);
  await shot(page, '02-tour-bell-mobile');
  while ((await page.textContent('#tour-next')) !== 'Done') await page.click('#tour-next');
  await page.click('#tour-next');
  assert.ok(await page.locator('#tour').isHidden());
});

await check('empty state with the Notes brand and the orb', async () => {
  await page.getByText('No recordings yet').waitFor();
  assert.equal(await page.textContent('.top-brand strong'), 'Notes');
  assert.equal(await page.title(), 'Notes');
  assert.ok(await page.locator('#record-fab').isVisible());
  assert.ok(await page.locator('#record-fab canvas').evaluate((c) => c.width > 0));
  await noOverflow(page);
  await shot(page, '03-empty-mobile');
});

await check('service worker controls the page and caches the shell', async () => {
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 10000 }).catch(async () => { await page.reload(); });
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 10000 });
  const version = readFileSync(join(WEB, 'sw.js'), 'utf8').match(/VERSION = '([^']+)'/)[1];
  assert.ok((await page.evaluate(async () => caches.keys())).includes('notes-' + version));
});

await check('manifest is installable as Notes', async () => {
  const cdp = await phone.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  assert.deepEqual(installabilityErrors.filter((e) => e.errorId !== 'in-incognito'), []);
  const { errors: manifestErrors, data: manifest } = await cdp.send('Page.getAppManifest');
  assert.deepEqual(manifestErrors, []);
  assert.equal(JSON.parse(manifest).name, 'Notes');
});

await check("account menu and What's new panel", async () => {
  await page.locator('#avatar-initials', { hasText: 'VR' }).waitFor();
  await page.click('#avatar');
  await page.locator('#user-menu').waitFor();
  assert.equal(await page.textContent('#menu-email'), 'victor.ramirez@themindfactory.es');
  assert.ok(await page.locator('#news-dot').isVisible());
  await page.waitForTimeout(300);
  await shot(page, '04-menu-mobile');
  await page.locator('#user-menu').getByRole('button', { name: "What's new" }).click();
  await page.locator('#news[open]').getByText('Memois is now Notes').waitFor();
  await page.waitForTimeout(400);
  await shot(page, '05-news-mobile');
  await page.locator('#news').getByRole('button', { name: 'Close' }).click();
  assert.ok(await page.locator('#news-dot').isHidden());
});

await check('settings: ElevenLabs only, Cortex notes, notifications on', async () => {
  await page.click('[data-tab=settings]');
  await page.getByText('Signed in to TMF as victor.ramirez@themindfactory.es').waitFor();
  await page.getByText('ElevenLabs Scribe v3', { exact: true }).waitFor();
  assert.equal(await page.locator('#model').count(), 0, 'no model picker: ElevenLabs only');
  assert.doesNotMatch(await page.textContent('#view'), /AssemblyAI/);
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByText('Notifications are on.').waitFor();
  const rel = page.getByRole('checkbox', { name: /new version of Notes/ });
  assert.ok(await rel.isChecked(), 'every kind is on by default');
  await rel.uncheck();
  await page.getByText('Notification settings saved.').waitFor();
  assert.equal((await (await page.request.get(BASE + 'api/me')).json()).prefs.release, false, 'saved in the profile');
  await page.reload();
  assert.equal(await page.getByRole('checkbox', { name: /new version of Notes/ }).isChecked(), false);
  await page.getByRole('checkbox', { name: /new version of Notes/ }).check();
  await page.getByText('Notification settings saved.').waitFor();
  await noOverflow(page);
  await shot(page, '06-settings-mobile');
});

// ---------- desktop: Laura follows Víctor's meeting live ----------
const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone'] });
await signIn(desk, 'tok-laura');
await desk.routeWebSocket(/api\.elevenlabs\.io/, liveScribe);
const dpage = await desk.newPage();
watchErrors(dpage);
await dpage.goto(BASE);
await dpage.locator('#tour').waitFor();
await dpage.keyboard.press('Escape');

let liveId;
await check('live: the phone records and shows the transcript as it is spoken', async () => {
  await page.click('[data-tab=home]');
  await startMic(page);
  await page.locator('#live-state', { hasText: 'Live' }).waitFor({ timeout: 10000 });
  await page.locator('#live-text', { hasText: 'Buenos días, equipo.' }).waitFor({ timeout: 15000 });
  await page.locator('#live-text', { hasText: 'Hoy revisamos el lanzamiento de Notes.' }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
  assert.ok(await page.locator('#rec-orb').evaluate((c) => c.width > 0 && Math.abs(c.width / c.height - c.clientWidth / c.clientHeight) < 0.02), 'the orb is drawn round and whole, not stretched');
  await shot(page, '07-recording-live-mobile');
});

await check('live: a teammate is told and follows the transcript and notes from her computer', async () => {
  await dpage.locator('#bell-badge').waitFor({ timeout: 10000 });
  await dpage.locator('.toast', { hasText: 'is recording' }).waitFor();
  await dpage.locator('.item.is-live').waitFor();
  await shot(dpage, '08-live-notified-desktop');
  await dpage.click('.item.is-live');
  liveId = dpage.url().split('/').pop();
  await dpage.locator('.live-banner', { hasText: 'Victor Ramirez is recording this meeting' }).waitFor();
  await dpage.locator('.tabs-row').getByRole('tab', { name: 'Transcript' }).click();
  await dpage.locator('.utterances li', { hasText: 'Perfecto, yo lo despliego el viernes.' }).waitFor({ timeout: 20000 });
  await dpage.locator('.utterances .spk', { hasText: 'Víctor' }).first().waitFor(); // "yo soy Víctor" names the speaker
  await dpage.locator('.utterances .spk', { hasText: 'Laura' }).first().waitFor();
  await shot(dpage, '09-live-transcript-desktop');
  await dpage.locator('.tabs-row').getByRole('tab', { name: 'Notes' }).click();
  await dpage.locator('.note-block', { hasText: 'El equipo empieza a revisar' }).waitFor({ timeout: 20000 });
  assert.ok(await dpage.locator('.notes-meta', { hasText: 'Live notes' }).count());
  await shot(dpage, '10-live-notes-desktop');
});

await check('live: Cortex notes reach the recorder too', async () => {
  await page.locator('#live-notes', { hasText: 'El equipo empieza a revisar' }).waitFor({ timeout: 15000 });
  await shot(page, '11-recording-notes-mobile');
});

await check('live minutes: teammates follow the meeting as minutes on a computer and a phone', async () => {
  // Computer: "Live now" on top of the list opens the live minutes, transcript and minutes side by side.
  await dpage.goto(BASE + '#/');
  await dpage.locator('.live-now .live-link', { hasText: 'Victor Ramirez' }).click();
  await dpage.waitForURL(/#\/live\//);
  assert.equal(dpage.url().split('/').pop(), liveId);
  await dpage.locator('#acta-state .chip-live').waitFor();
  await dpage.locator('#acta-stream .utterances li', { hasText: 'Perfecto, yo lo despliego el viernes.' }).waitFor({ timeout: 15000 });
  await dpage.locator('#acta-speakers li', { hasText: 'Víctor' }).waitFor();
  await dpage.locator('#acta-speakers li', { hasText: 'Laura' }).waitFor();
  await dpage.locator('#acta-minutes .note-block', { hasText: 'El equipo empieza a revisar' }).waitFor({ timeout: 15000 });
  assert.ok(await dpage.locator('#acta-transcript-pane').isVisible() && await dpage.locator('#acta-minutes-pane').isVisible(), 'both panes on a computer');
  assert.match(await dpage.textContent('#acta-clock'), /^\d+:\d\d$/);
  await noOverflow(dpage);
  await noPageScroll(dpage);
  // Summary in full; tasks folded to a count and their first line, one click from the detail.
  const tasks = dpage.locator('#acta-minutes details[data-fold=tasks]');
  await tasks.locator('.fold-peek', { hasText: 'Desplegar Notes' }).waitFor();
  assert.equal(await tasks.getAttribute('open'), null, 'folded on a computer');
  assert.equal(await tasks.locator('.fold-count').textContent(), '1');
  await tasks.locator('summary').click();
  await tasks.locator('.tasks li', { hasText: 'Desplegar Notes' }).waitFor();
  await shot(dpage, '11a-live-minutes-desktop');
  // The recording's live banner links here too.
  await dpage.locator('#acta-meta a', { hasText: 'Open the recording' }).click();
  await dpage.locator('.live-banner a', { hasText: 'Open live minutes' }).click();
  await dpage.waitForURL(/#\/live\//);

  // Phone: one pane at a time, transcript first, Minutes one tap away.
  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await signIn(mob, 'tok-laura');
  const m = await mob.newPage();
  watchErrors(m);
  await m.goto(BASE + '#/live/' + liveId);
  await m.locator('#acta-stream .utterances li', { hasText: 'Hoy revisamos el lanzamiento de Notes.' }).waitFor({ timeout: 15000 });
  assert.ok(await m.locator('#tour').isHidden(), 'a shared link is not hijacked by the first-run tour');
  assert.ok(await m.locator('#acta-minutes-pane').isHidden(), 'one pane at a time on a phone');
  await noOverflow(m);
  await shot(m, '11b-live-transcript-mobile');
  await m.getByRole('tab', { name: /Minutes/ }).tap();
  await m.locator('#acta-minutes .note-block', { hasText: 'El equipo empieza a revisar' }).waitFor({ timeout: 15000 });
  assert.ok(await m.locator('#acta-transcript-pane').isHidden());
  await noOverflow(m);
  await shot(m, '11c-live-minutes-mobile');
  await mob.close();
});

await check('agents read the live meeting with a read-only token', async () => {
  await dpage.goto(BASE + '#/agents');
  await dpage.locator('.page', { hasText: 'You have no tokens yet.' }).waitFor();
  await dpage.fill('#token-name', 'Claude in CAS');
  await dpage.getByRole('button', { name: 'Create token' }).click();
  await dpage.locator('#modal[open] #new-token').waitFor();
  const token = await dpage.inputValue('#new-token');
  assert.match(token, /^nt_/);
  await shot(dpage, '12-agent-token-desktop');
  await dpage.locator('#modal').getByRole('button', { name: 'Done' }).click();
  const live = await (await fetch(BASE + 'api/live', { headers: { authorization: 'Bearer ' + token } })).json();
  assert.equal(live[0].id, liveId);
  assert.ok(live[0].live.segments.length >= 2, 'the agent sees the live lines');
  const ro = await fetch(`${BASE}api/recordings/${liveId}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + token } });
  assert.equal(ro.status, 403);
  await dpage.locator('.token-list', { hasText: 'Claude in CAS' }).waitFor();
  await noOverflow(dpage);
  await shot(dpage, '13-agents-desktop');
});

await check('live: the recorder sees who watches, a pause shows to everyone, anyone names a speaker, spend is shown', async () => {
  await dpage.goto(BASE + '#/live/' + liveId);
  await dpage.locator('#acta-stream .utterances li', { hasText: 'Perfecto, yo lo despliego el viernes.' }).waitFor({ timeout: 15000 });
  // The recorder's screen is the same live view: who is watching and who joined.
  await page.locator('#rec-bar .chip', { hasText: /\d+ watching/ }).waitFor({ timeout: 15000 });
  await page.locator('#live-text .acta-event', { hasText: 'joined the meeting' }).first().waitFor({ timeout: 15000 });
  assert.ok(await page.locator('[data-rec-flag=share]').isChecked() && await page.locator('[data-rec-flag=commands]').isChecked(), 'live for the team and requests to Cortex are on by default');
  // Pause: everyone following sees it, and the transcript says who paused.
  await page.click('#rec-pause');
  assert.equal(await page.getAttribute('#rec-pause', 'aria-pressed'), 'true');
  assert.match(await page.textContent('#rec-hint'), /Paused/);
  await dpage.locator('#acta-bar .chip', { hasText: 'Paused' }).waitFor({ timeout: 15000 });
  await dpage.locator('#acta-stream .acta-event', { hasText: 'paused the recording' }).waitFor({ timeout: 15000 });
  await shot(page, '12a-recorder-paused-mobile');
  await shot(dpage, '12b-live-paused-desktop');
  await page.click('#rec-pause');
  assert.doesNotMatch(await page.textContent('#rec-hint'), /Paused/);
  await dpage.locator('#acta-stream .acta-event', { hasText: 'resumed the recording' }).waitFor({ timeout: 15000 });
  assert.equal(await dpage.locator('#acta-bar .chip', { hasText: 'Paused' }).count(), 0);
  // Anyone gives a speaker the right name; the recorder sees it too.
  await dpage.locator('#acta-speakers .spk-name', { hasText: 'Laura' }).first().click();
  await dpage.locator('#modal[open] #spk-name').fill('Laura Gómez');
  await dpage.locator('#spk-name').press('Enter');
  await dpage.locator('#acta-speakers .spk-name', { hasText: 'Laura Gómez' }).waitFor({ timeout: 10000 });
  await page.locator('#rec-speakers .spk-name', { hasText: 'Laura Gómez' }).waitFor({ timeout: 15000 });
  // What the meeting costs so far: ElevenLabs minutes and Cortex calls.
  await dpage.locator('#acta-bar .usage', { hasText: 'ElevenLabs' }).waitFor();
  assert.match(await dpage.textContent('#acta-bar .usage'), /Cortex \d+ calls?/);
  await noOverflow(page);
  assert.ok(await dpage.evaluate(() => document.querySelector('#acta').getBoundingClientRect().right <= innerWidth), 'the live minutes fit the width');
  await noPageScroll(dpage);
  await shot(page, '12c-recorder-names-mobile');
  await shot(dpage, '12d-live-names-desktop');
});

await check('stop: transcribed with speakers, final notes, decisions and tasks with their moment', async () => {
  await page.getByRole('button', { name: 'Stop and save' }).click();
  await page.waitForURL(/#\/r\//);
  await page.locator('.detail .chip', { hasText: 'Transcribed' }).waitFor({ timeout: 30000 });
  await page.locator('.note-block', { hasText: 'acordó desplegarlo el viernes' }).waitFor({ timeout: 20000 });
  assert.equal(await page.locator('.title-input').inputValue(), 'Lanzamiento de Notes', 'Cortex named the meeting');
  await page.locator('.note-block', { hasText: 'Decisions' }).locator('.ts').waitFor();
  await page.locator('.tasks li', { hasText: 'Víctor' }).first().waitFor();
  await shot(page, '14-notes-mobile');
  await page.locator('.player .pl-play:not([disabled])').waitFor({ timeout: 10000 });
  await page.locator('.tasks .ts').first().click();
  await page.locator('.player.is-playing').waitFor({ timeout: 5000 });
  await page.locator('.player .pl-play').click(); // pause
  await page.locator('.tabs-row').getByRole('tab', { name: 'Transcript' }).click();
  await page.locator('.utterances li', { hasText: 'Hoy revisamos' }).waitFor();
  assert.equal(await page.locator('.utterances .ts').count(), 2);
  assert.deepEqual(await page.locator('.utterances .spk').evaluateAll((l) => l.map((x) => x.firstChild.textContent.trim())), ['Víctor', 'Laura']);
  await shot(page, '15-transcript-mobile');
  await page.locator('.tabs-row').getByRole('tab', { name: 'Details' }).click();
  const facts = await page.locator('.facts').innerText();
  for (const label of ['SIZE', 'FORMAT', 'DURATION', 'SPEAKERS', 'LANGUAGE', 'SOURCE', 'TRANSCRIPTION']) assert.match(facts, new RegExp(label, 'i'));
  assert.match(facts, /WebM · Opus/);
  assert.match(facts, /Spanish/);
  assert.match(facts, /ElevenLabs Scribe v3/);
  assert.match(facts, /\d+(\.\d)? (KB|MB)/);
  assert.match(facts, /2 \(A · Víctor, B · Laura\)/);
  await shot(page, '16-details-mobile');
});

await check('search: everywhere, with filters and inside a recording', async () => {
  await page.locator('.tabs-row').getByRole('tab', { name: 'Notes' }).click();
  await page.fill('#dq', 'viernes');
  await page.locator('#panel mark').first().waitFor();
  assert.match(await page.locator('.tabs-row').innerText(), /Transcript\s*1/);
  await shot(page, '17-search-detail-mobile');
  await page.fill('#dq', '');
  await page.click('#top-back');
  await page.fill('#q', 'despliego');
  await page.locator('.item-snip mark', { hasText: 'despliego' }).waitFor();
  await shot(page, '18-search-all-mobile');
  await page.fill('#q', '');
  // Recordings are grouped by day, with who made each one.
  await page.locator('.day .group-title', { hasText: 'Today' }).waitFor();
  assert.match(await page.locator('.rows .item').first().innerText(), /Victor Ramirez/);
  await page.selectOption('#f-status', 'attention');
  await page.getByText('Nothing matches with these filters.').waitFor();
  await page.selectOption('#f-status', 'done');
  await page.selectOption('#f-who', 'victor.ramirez@themindfactory.es');
  await page.selectOption('#f-when', 'today');
  assert.equal(await page.locator('.rows .item').count(), 1);
  assert.match(await page.textContent('.results'), /^1 recording/);
  await shot(page, '19-search-filters-mobile');
  await page.getByRole('button', { name: 'Clear' }).click();
  assert.equal(await page.inputValue('#f-status'), '');
});

await check('back to the previous screen, and pull down to refresh', async () => {
  assert.ok(await page.locator('#top-back').isHidden(), 'no back button on the home screen');
  await page.click('#avatar');
  await page.click('#user-menu a[href="#/settings"]');
  await page.locator('#h-in').waitFor();
  await page.click('#top-back');
  await page.waitForFunction(() => ['', '#/'].includes(location.hash));
  let calls = 0;
  const count = (r) => { if (/\/api\/recordings$/.test(r.url())) calls++; };
  page.on('request', count);
  await page.evaluate(() => {
    const at = (y) => [new Touch({ identifier: 1, target: document.body, clientX: 200, clientY: y })];
    const fire = (type, y) => document.body.dispatchEvent(new TouchEvent(type, { touches: type === 'touchend' ? [] : at(y), changedTouches: at(y), bubbles: true }));
    scrollTo(0, 0);
    fire('touchstart', 100); fire('touchmove', 140); fire('touchmove', 220);
    if (!document.querySelector('#ptr.is-ready')) throw new Error('no pull indicator');
    fire('touchend', 220);
  });
  await page.waitForFunction(() => document.querySelector('#ptr').hidden);
  page.off('request', count);
  assert.ok(calls >= 1, 'pulling down asks the server again');
});

await check('offline: records into the outbox and uploads when back online', async () => {
  await phone.setOffline(true);
  await page.goto(BASE + '#/');
  await page.reload();
  await page.getByText('Offline', { exact: true }).waitFor();
  await startMic(page);
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Stop and save' }).click();
  await page.locator('.detail .chip', { hasText: 'Waiting to upload' }).waitFor();
  await shot(page, '20-offline-mobile');
  await phone.setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.locator('.detail .chip', { hasText: /Transcribing|Transcribed/ }).waitFor({ timeout: 20000 });
});

await check('a failed transcription shows a recoverable error; delete asks in a modal', async () => {
  scribeFails = true;
  await page.evaluate(() => { location.hash = '#/'; });
  await startMic(page);
  await page.waitForTimeout(2000);
  await page.getByRole('button', { name: 'Stop and save' }).click();
  await page.getByText('Audio could not be decoded (mock).').waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  assert.match(await page.locator('.detail .meta').innerText(), /^You ·/);
  await shot(page, '21-error-mobile');
  scribeFails = false;
  // The tapped button shows its own spinner and ignores taps while its request is on the way (held here).
  let send;
  const held = new Promise((r) => { send = r; });
  await page.route('**/api/recordings/*/transcribe', async (route) => { await held; await route.continue(); });
  let finish;
  scribeHold = new Promise((r) => { finish = r; });
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.locator('.actions button[aria-busy=true]', { hasText: 'Try again' }).waitFor();
  await page.getByRole('button', { name: 'Try again' }).click({ force: true }); // a second tap does nothing
  await shot(page, '21b-busy-button-mobile');
  send();
  // ElevenLabs reports no progress for a file, so Notes shows an estimate until it is done.
  await page.locator('.progress-box progress').waitFor();
  await page.waitForFunction(() => /^\d+%$/.test(document.querySelector('.progress-box .pct')?.textContent ?? '') && document.querySelector('.item .chip .pct'));
  await page.waitForTimeout(1200);
  await shot(page, '21c-transcribing-progress-mobile');
  finish();
  scribeHold = null;
  await page.getByRole('button', { name: 'Share audio, transcript and notes' }).waitFor({ timeout: 20000 });
  assert.ok(await page.locator('.progress-box').count() === 0, 'the estimate goes away when it is done');
  await page.unroute('**/api/recordings/*/transcribe');
  // Share: "Preparing…" with a spinner while a long audio downloads (held here), then the sheet or the files.
  let sendAudio;
  const audioHeld = new Promise((r) => { sendAudio = r; });
  await page.route('**/api/recordings/*/audio', async (route) => { if (route.request().method() === 'GET') await audioHeld; await route.continue(); });
  await page.reload(); // forget the copy this phone uploaded, so the audio comes from the server
  await page.getByRole('button', { name: 'Share audio, transcript and notes' }).click();
  await page.locator('[data-action=share][aria-busy=true]', { hasText: 'Preparing…' }).waitFor();
  await shot(page, '21d-share-preparing-mobile');
  sendAudio();
  await page.locator('[data-action=share]:not([aria-busy])').waitFor(); // shared, downloaded or "Ready: tap to share"
  assert.match(await page.locator('[data-action=share] .lbl').textContent(), /^(Share audio, transcript and notes|Ready: tap to share)$/, 'Preparing… goes away');
  await page.unroute('**/api/recordings/*/audio');
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.locator('#modal[open]', { hasText: 'Delete this recording?' }).waitFor();
  await page.waitForTimeout(300);
  await shot(page, '22-delete-modal-mobile');
  await page.locator('#modal').getByRole('button', { name: 'Delete' }).click();
  await page.getByText('Recording deleted.').waitFor();
});

await check('unfinished recording is recovered after a crash', async () => {
  const p2 = await phone.newPage();
  await p2.goto(BASE);
  await startMic(p2);
  await p2.locator('#rec-time', { hasText: /^0:0[3-9]$/ }).waitFor({ timeout: 15000 }); // a few seconds of audio saved, however slow the start
  await p2.close({ runBeforeUnload: false });
  await page.goto(BASE + '#/');
  await page.reload();
  await page.getByText('Recovered an unfinished recording.').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 3 && !document.querySelector('.item .chip-warn'), null, { timeout: 20000 });
});

await check('release notice: every user gets it in the bell and it opens What’s new', async () => {
  await dpage.goto(BASE + '#/');
  await dpage.waitForTimeout(500);
  const before = await unread(dpage);
  execFileSync(process.execPath, [SERVER, 'announce', '2.0.0', 'Notes 2.0 is here', 'Memois is now Notes: live transcripts, AI notes and tasks.'], { env: ENV });
  // The CLI is another process: the open app gets the notice pushed to the bell without reloading.
  await dpage.waitForFunction((n) => !document.querySelector('#bell-badge').hidden && Number(document.querySelector('#bell-badge').textContent) > n, before, { timeout: 10000 });
  await dpage.click('#bell');
  assert.equal(await unread(dpage), before + 1, 'opening the bell does not mark anything as read');
  await dpage.locator('#bell-panel .notif-release', { hasText: 'Notes 2.0 is here' }).waitFor();
  await dpage.waitForTimeout(300);
  await shot(dpage, '23-bell-desktop');
  await dpage.locator('#bell-panel .notif-release').click();
  await dpage.locator('#news[open]').waitFor();
  await dpage.waitForTimeout(400);
  await shot(dpage, '24-news-desktop');
  await dpage.keyboard.press('Escape');
  await dpage.waitForFunction((n) => (document.querySelector('#bell-badge').hidden ? 0 : Number(document.querySelector('#bell-badge').textContent)) === n, before);
});

await check('bell: mark one notice as read, then all of them, on every device', async () => {
  const before = await unread(dpage);
  execFileSync(process.execPath, [SERVER, 'announce', '2.0.1', 'Notes 2.0.1', 'Full screen again.'], { env: ENV });
  await dpage.waitForFunction((n) => !document.querySelector('#bell-badge').hidden && Number(document.querySelector('#bell-badge').textContent) === n + 1, before, { timeout: 10000 });
  await dpage.click('#bell');
  const row = dpage.locator('#bell-panel .notif-row', { hasText: 'Notes 2.0.1' });
  await row.locator('.notif.is-unread').waitFor();
  await dpage.waitForTimeout(300);
  await shot(dpage, '25-bell-unread-desktop');
  await row.getByRole('button', { name: 'Mark as read' }).click();
  await row.locator('.notif:not(.is-unread)').waitFor();
  assert.equal(await row.locator('.notif-read').count(), 0, 'a read notice has no ✓');
  assert.equal(await unread(dpage), before);
  if (before) {
    await dpage.getByRole('button', { name: 'Mark all as read' }).click();
    await dpage.locator('#bell-panel .notif.is-unread').first().waitFor({ state: 'detached' });
  }
  await dpage.locator('#bell-badge').waitFor({ state: 'hidden' });
  assert.ok(await dpage.locator('#bell-all').isHidden(), 'nothing left to mark');
  await shot(dpage, '26-bell-read-desktop');
  await dpage.reload();
  await dpage.waitForTimeout(800);
  assert.equal(await unread(dpage), 0, 'saved on the server, not just on screen');
});

await check('Spanish by default, English one tap away, and the bell speaks Spanish', async () => {
  const es = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await signIn(es, 'tok-victor', 'es');
  const p = await es.newPage();
  watchErrors(p);
  await p.goto(BASE);
  await p.locator('#tour').waitFor();
  assert.equal(await p.textContent('#tour-title'), 'Grabar');
  assert.match(await p.textContent('#tour-step'), /^1 de \d$/);
  await p.keyboard.press('Escape');
  assert.equal(await p.getAttribute('html', 'lang'), 'es');
  await p.locator('#h-list', { hasText: 'Grabaciones' }).waitFor();
  await p.locator('.results', { hasText: /grabaciones/ }).waitFor({ timeout: 15000 });
  await noOverflow(p);
  await shot(p, '40-home-es-mobile');
  // Víctor has not read the release notices: they come from the Spanish release notes.
  await p.click('#bell');
  await p.locator('#bell-panel .notif-release', { hasText: 'Memois ahora es Notes' }).waitFor();
  await p.getByRole('button', { name: 'Marcar todo como leído' }).waitFor();
  assert.ok(await p.getByRole('button', { name: 'Marcar como leído' }).count() >= 1);
  await p.waitForTimeout(300);
  await shot(p, '41-bell-es-mobile');
  await p.keyboard.press('Escape');
  await p.goto(BASE + '#/settings');
  await p.locator('h1', { hasText: 'Ajustes' }).waitFor();
  await p.selectOption('#lang', 'en');
  await p.locator('h1', { hasText: 'Settings' }).waitFor({ timeout: 10000 });
  assert.equal(await p.getAttribute('html', 'lang'), 'en');
  await p.selectOption('#lang', 'es');
  await p.locator('h1', { hasText: 'Ajustes' }).waitFor({ timeout: 10000 });
  await shot(p, '42-settings-es-mobile');
  await es.close();
});

await check('update banner appears for a new service worker', async () => {
  // Service worker update checks bypass Playwright routing, so a new version is written to disk and restored.
  const swFile = join(WEB, 'sw.js');
  const original = readFileSync(swFile, 'utf8');
  writeFileSync(swFile, original.replace(/VERSION = '[^']+'/, "VERSION = 'test-next'"));
  try {
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await page.locator('#update').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Update' }).click();
    await page.waitForFunction(async () => (await caches.keys()).includes('notes-test-next'), null, { timeout: 15000 });
  } finally {
    writeFileSync(swFile, original);
  }
});

await check('no horizontal overflow at 320px', async () => {
  await page.setViewportSize({ width: 320, height: 640 });
  for (const h of ['#/', '#/settings', '#/help', '#/agents']) { await page.goto(BASE + h); await noOverflow(page); }
  await page.goto(BASE + '#/r/' + liveId);
  await page.locator('.player').waitFor();
  await noOverflow(page);
  await shot(page, '25-detail-320');
});

await check('desktop: teammate view is read-only, split view, source choice and recorder', async () => {
  await dpage.goto(BASE + '#/r/' + liveId);
  await dpage.locator('.note-block', { hasText: 'acordó desplegarlo' }).waitFor();
  assert.equal(await dpage.locator('#name').count(), 0, 'read-only title');
  assert.equal(await dpage.getByRole('button', { name: 'Delete' }).count(), 0, 'no delete');
  await noPageScroll(dpage);
  await shot(dpage, '26-split-desktop');
  await dpage.click('#record-fab');
  await dpage.locator('#source').waitFor();
  await shot(dpage, '27-source-desktop');
  await dpage.getByRole('button', { name: 'Microphone only' }).click();
  await dpage.locator('#live-text', { hasText: 'Buenos días' }).waitFor({ timeout: 15000 });
  await dpage.keyboard.press('Tab'); // focus stays inside the recorder (shell is inert)
  assert.ok(await dpage.evaluate(() => document.activeElement.closest('#recorder, #modal') !== null));
  await shot(dpage, '28-recorder-desktop');
  await dpage.getByRole('button', { name: 'Discard' }).click();
  await dpage.locator('#modal').getByRole('button', { name: 'Discard' }).click();
  await dpage.getByText('Recording discarded.').waitFor();
  await dpage.setViewportSize({ width: 768, height: 1024 });
  await dpage.goto(BASE + '#/r/' + liveId);
  await noOverflow(dpage);
  await shot(dpage, '29-detail-768');
});

await check('finder: a long history comes newest first, by day, twenty to a page', async () => {
  const day = 86400000;
  for (let i = 0; i < 24; i++) {
    const meta = { name: `Stand-up ${i + 1}`, createdAt: Date.now() - (i + 1) * day * 0.6, mimeType: 'audio/webm;codecs=opus', source: 'mic', durationMs: 60000 + i * 1000 };
    const res = await fetch(`${BASE}api/recordings/${crypto.randomUUID()}/audio`, { method: 'PUT', headers: { cookie: 'tmfint_access_token=tok-laura', 'content-type': 'application/octet-stream', 'x-memois-meta': encodeURIComponent(JSON.stringify(meta)) }, body: new Uint8Array(2048) });
    assert.equal(res.status, 200);
  }
  await dpage.setViewportSize({ width: 1440, height: 900 });
  await dpage.goto(BASE + '#/');
  await dpage.reload();
  await dpage.locator('.results', { hasText: 'page 1 of 2' }).waitFor({ timeout: 15000 });
  assert.equal(await dpage.locator('.rows .item').count(), 20);
  assert.ok(await dpage.locator('.day').count() > 3, 'grouped by day');
  await dpage.locator('.hero').waitFor();
  await noOverflow(dpage);
  await noPageScroll(dpage);
  await shot(dpage, '30-home-desktop');
  await dpage.getByRole('button', { name: 'Older' }).click();
  await dpage.locator('.results', { hasText: 'page 2 of 2' }).waitFor();
  assert.ok(await dpage.locator('.rows .item').count() >= 1);
  await dpage.selectOption('#f-who', 'laura.garcia@themindfactory.es');
  await dpage.locator('.results', { hasText: '24 recordings' }).waitFor();
  await dpage.fill('#q', 'Stand-up 7');
  await dpage.locator('.results', { hasText: /^1 recording/ }).waitFor();
  await shot(dpage, '31-finder-desktop');
  await dpage.getByRole('button', { name: 'Clear' }).click();
  // Phone: the same list, compact.
  await page.goto(BASE + '#/');
  await page.reload();
  await page.locator('.results', { hasText: 'page 1 of 2' }).waitFor({ timeout: 15000 });
  await noOverflow(page);
  await shot(page, '32-home-mobile');
  await page.evaluate(() => document.querySelector('.finder').scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await shot(page, '33-list-mobile');
});

// Offline fetches fail on purpose in the offline check; EventSource reconnects log while offline.
await check('no console errors', async () => assert.deepEqual(errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to fetch|ERR_NETWORK_CHANGED|EventSource/.test(e)), []));

await browser.close();
api.kill(); web.close(); login.close(); xi.close(); cortex.close();
rmSync(data, { recursive: true, force: true });
writeFileSync(`${OUT}/results.json`, JSON.stringify({ base: BASE, results, errors }, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
