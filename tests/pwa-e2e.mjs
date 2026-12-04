// End-to-end check of the team PWA (web/ + server/) in headless Chromium with a fake microphone.
// It starts the whole stack itself: a stub TMF login (Supabase /auth/v1/user), the real API
// (server/server.mjs) and a static server that proxies api/ like Caddy does in production.
//
//   npm i --no-save playwright && node tests/pwa-e2e.mjs
//
// Optional env: SPEECH_WAV (audio fed to the fake mic), AAI_KEY (real AssemblyAI call from the server;
// otherwise a stub; ElevenLabs is always a stub), CHROME_PATH (Chromium executable), OUT (screenshot folder, default artifacts/mobile-pwa).
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { spawn } from 'node:child_process';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const OUT = process.env.OUT ?? 'artifacts/mobile-pwa';
const KEY = process.env.AAI_KEY;
const WEB = fileURLToPath(new URL('../web/', import.meta.url));
mkdirSync(OUT, { recursive: true });

// ---------- stack ----------
const listen = (handler) => new Promise((ok) => { const s = createServer(handler).listen(0, '127.0.0.1', () => ok(s)); });
const USERS = { 'tok-victor': 'victor.ramirez@themindfactory.es', 'tok-laura': 'laura.garcia@themindfactory.es' };
const login = await listen((req, res) => {
  const email = USERS[(req.headers.authorization ?? '').replace('Bearer ', '')];
  res.writeHead(email ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(email ? { email } : {}));
});
// AssemblyAI stub: two speakers after a couple of polls; universal-2 fails, to check the error path.
const jobs = new Map();
const aai = await listen(async (req, res) => {
  let body = '';
  for await (const c of req) if (req.url !== '/upload') body += c;
  const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/upload') return json({ upload_url: 'https://cdn.assemblyai.com/upload/mock' });
  if (req.method === 'POST') { const id = 'mock-' + (jobs.size + 1); jobs.set(id, { polls: 0, fail: JSON.parse(body).speech_models.length === 1 }); return json({ id, status: 'queued' }); }
  const job = jobs.get(req.url.split('/').pop());
  if (!job) return json({ error: 'Not found' }, 404);
  if (job.fail) return json({ status: 'error', error: 'Audio could not be decoded (mock).' });
  return json(++job.polls < 2 ? { status: 'processing' } : {
    status: 'completed', text: 'Good morning everyone. Sounds good.', speech_model_used: 'universal-3-5-pro',
    utterances: [{ speaker: 'A', text: "Good morning everyone. Let's review the launch plan.", start: 0 }, { speaker: 'B', text: 'Sounds good. Notifications are ready.', start: 4200 }],
  });
});
// ElevenLabs stub: Scribe answers in one go with words tagged by speaker.
const xi = await listen(async (req, res) => {
  for await (const _ of req); // drain the upload
  const w = (text, start, speaker_id, type = 'word') => ({ text, start, end: start + 0.4, type, speaker_id });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ text: 'Buenas tardes. Empezamos con la demo.', words: [w('Buenas', 0, 'speaker_0'), w(' ', 0.4, 'speaker_0', 'spacing'), w('tardes.', 0.5, 'speaker_0'), w('Empezamos con la demo.', 2.1, 'speaker_1')] }));
});
const data = mkdtempSync(join(tmpdir(), 'memois-e2e-'));
const apiPort = 32000 + Math.floor(Math.random() * 1000);
const api = spawn(process.execPath, [fileURLToPath(new URL('../server/server.mjs', import.meta.url))], {
  env: { ...process.env, PORT: String(apiPort), DATA_DIR: data, SUPABASE_URL: `http://127.0.0.1:${login.address().port}`, SUPABASE_ANON_KEY: 'anon', ASSEMBLYAI_API_KEY: KEY ?? 'mock', POLL_MS: '1000', ELEVENLABS_API_KEY: 'mock', ELEVENLABS_BASE: `http://127.0.0.1:${xi.address().port}/v1`, ...(KEY ? {} : { ASSEMBLYAI_BASE: `http://127.0.0.1:${aai.address().port}` }) },
  stdio: 'inherit',
});
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const web = await listen((req, res) => {
  if (req.url.startsWith('/api/')) return req.pipe(request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }));
  const path = new URL(req.url, 'http://x').pathname.replace(/^\/$/, '/index.html');
  try { const b = readFileSync(join(WEB, path)); res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }); res.end(b); }
  catch { res.writeHead(404); res.end(); }
});
const BASE = `http://127.0.0.1:${web.address().port}/`;
for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${apiPort}/api/me`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
const signIn = (context, token) => context.addCookies([{ name: 'tmfint_access_token', value: token, domain: '127.0.0.1', path: '/' }]);

const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'];
if (process.env.SPEECH_WAV) args.push(`--use-file-for-fake-audio-capture=${process.env.SPEECH_WAV}`);
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args });
const results = [];
const errors = [];
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }); console.log('ok  ', name); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log('FAIL', name, '-', e.message); }
};
const shot = async (page, name) => {
  await page.locator('#view[data-enter]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {}); // let the entry motion end
  return page.screenshot({ path: `${OUT}/${name}.png`, animations: 'disabled' });
};
const noOverflow = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'horizontal overflow');

// ---------- phone (Android Chrome profile) ----------
const phone = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  permissions: ['microphone', 'notifications'],
});
await signIn(phone, 'tok-victor');
await phone.grantPermissions(['microphone', 'notifications'], { origin: BASE.slice(0, -1) }); // random port: grant per origin
const page = await phone.newPage();
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
await page.goto(BASE);

await check('first run starts the tour', async () => {
  await page.locator('#tour').waitFor();
  assert.equal(await page.textContent('#tour-step'), '1 of 5');
  await page.waitForTimeout(400);
  await shot(page, '01-tour-record-mobile');
  await page.click('#tour-next');
  await page.click('#tour-next');
  await page.waitForTimeout(400);
  await shot(page, '02-tour-settings-mobile');
  await page.click('#tour-next');
  await page.click('#tour-next');
  assert.equal(await page.textContent('#tour-next'), 'Done');
  await page.click('#tour-next');
  assert.ok(await page.locator('#tour').isHidden());
});

await check('empty state and news dot', async () => {
  await page.getByText('No recordings yet').waitFor();
  assert.ok(await page.locator('#news-dot').isVisible());
  await noOverflow(page);
  await shot(page, '03-empty-mobile');
});

await check('service worker controls the page and caches the shell', async () => {
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 10000 }).catch(async () => { await page.reload(); });
  await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 10000 });
  const keys = await page.evaluate(async () => (await caches.keys()).join(','));
  assert.match(keys, /memois-/);
});

await check('manifest is installable (Chromium)', async () => {
  const cdp = await phone.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  // Headless contexts always report 'in-incognito'; anything else is a real manifest/SW problem.
  assert.deepEqual(installabilityErrors.filter((e) => e.errorId !== 'in-incognito'), []);
  const { errors: manifestErrors } = await cdp.send('Page.getAppManifest');
  assert.deepEqual(manifestErrors, []);
});

await check('settings: TMF account, no API key, notifications on, storage', async () => {
  await page.click('[data-tab=settings]');
  await page.getByText('Signed in to TMF as victor.ramirez@themindfactory.es').waitFor();
  assert.equal(await page.locator('#key').count(), 0);
  assert.deepEqual(await page.locator('#model optgroup').evaluateAll((g) => g.map((x) => x.label)), ['AssemblyAI', 'ElevenLabs']);
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByText('Notifications are on.').waitFor();
  await page.getByText(/Using .* MB/).waitFor();
  await noOverflow(page);
  await shot(page, '04-settings-mobile');
});

await check('record from the microphone and save', async () => {
  await page.click('[data-tab=home]');
  await page.click('#record-fab');
  await page.locator('#recorder').waitFor();
  await page.waitForTimeout(process.env.SPEECH_WAV ? 15500 : 4000);
  await shot(page, '05-recording-mobile');
  assert.notEqual(await page.textContent('#rec-time'), '0:00');
  await page.getByRole('button', { name: 'Stop and save' }).click();
  await page.getByText('Recording saved.').waitFor();
  assert.match(page.url(), /#\/r\//);
  await page.locator('.detail .chip', { hasText: 'Not transcribed' }).waitFor({ timeout: 20000 }); // uploaded to the server
  assert.ok(await page.locator('audio.player').count());
  await shot(page, '06-detail-ready-mobile');
});

await check('transcribe and show the transcript with speakers', async () => {
  await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
  await page.getByRole('button', { name: 'Transcribing…' }).waitFor();
  await shot(page, '07-transcribing-mobile');
  await page.locator('.utterances li').first().waitFor({ timeout: 180000 });
  assert.ok(await page.locator('.spk').count() >= 1);
  await page.locator('.detail .chip-ok').waitFor();
  await shot(page, '08-transcript-mobile');
});

await check('search finds a recording by transcript text', async () => {
  await page.click('.back');
  await page.fill('#q', 'zzz-nothing');
  await page.getByText('No recordings match').waitFor();
  await page.fill('#q', KEY ? 'review' : 'morning');
  assert.equal(await page.locator('.item').count(), 1);
  await shot(page, '09-search-mobile');
  await page.fill('#q', '');
});

await check("what's new clears the dot", async () => {
  await page.click('[data-tab=news]');
  await page.getByText('Memois for the whole TMF team').waitFor();
  assert.ok(await page.locator('#news-dot').isHidden());
  await noOverflow(page);
  await shot(page, '10-news-mobile');
});

await check('help guides open', async () => {
  await page.click('[data-tab=help]');
  await page.getByText('Install on your phone').click();
  await page.getByText('Add to Home Screen').first().waitFor();
  await noOverflow(page);
  await shot(page, '11-help-mobile');
});

await check('offline: opens, records into the outbox and uploads when back online', async () => {
  await phone.setOffline(true);
  await page.goto(BASE + '#/');
  await page.reload();
  await page.getByText('Offline', { exact: true }).waitFor();
  await page.click('#record-fab');
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Stop and save' }).click();
  await page.locator('.detail .chip', { hasText: 'Waiting to upload' }).waitFor();
  await shot(page, '12-offline-mobile');
  await phone.setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.locator('.detail .chip', { hasText: 'Not transcribed' }).waitFor({ timeout: 20000 });
});

await check('a failed transcription shows a recoverable error', async () => {
  if (KEY) return; // the failure comes from the AssemblyAI stub
  await page.click('[data-tab=settings]');
  await page.selectOption('#model', 'universal-2');
  await page.click('[data-tab=home]');
  await page.locator('.item').first().click();
  await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
  await page.getByText('Audio could not be decoded (mock).').waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  // Opened offline in the previous check: once online it must still know this recording is ours.
  assert.match(await page.locator('.detail .meta').innerText(), /^You ·/);
  assert.equal(await page.getByRole('button', { name: 'Delete' }).count(), 1);
  await shot(page, '13-error-mobile');
});

await check('the same recording transcribes with ElevenLabs', async () => {
  if (KEY) return;
  await page.click('[data-tab=settings]');
  await page.selectOption('#model', 'scribe_v3');
  await page.click('[data-tab=home]');
  await page.locator('.item').first().click();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Empezamos con la demo.').waitFor({ timeout: 20000 });
  await page.getByText('Buenas tardes.').waitFor();
  await shot(page, '13b-elevenlabs-mobile');
  await page.click('[data-tab=settings]');
  await page.selectOption('#model', 'universal-3-5-pro');
});

await check('unfinished recording is recovered after a crash', async () => {
  const p2 = await phone.newPage();
  await p2.goto(BASE);
  await p2.click('#record-fab');
  await p2.waitForTimeout(3500);
  await p2.close({ runBeforeUnload: false });
  await page.goto(BASE + '#/');
  await page.reload();
  await page.getByText('Recovered an unfinished recording.').waitFor();
  await page.waitForFunction(() => !document.querySelector('.chip-warn, .chip-busy'), null, { timeout: 20000 }); // uploaded
  assert.equal(await page.locator('.item').count(), 3);
  await shot(page, '14-recovered-mobile');
});

await check('update banner appears for a new service worker', async () => {
  // Service worker update checks bypass Playwright routing, so a new version is written to disk and restored.
  const swFile = join(WEB, 'sw.js');
  const original = readFileSync(swFile, 'utf8');
  writeFileSync(swFile, original.replace(/VERSION = '[^']+'/, "VERSION = 'test-next'"));
  try {
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await page.locator('#update').waitFor({ timeout: 15000 });
    await shot(page, '15-update-banner-mobile');
    await page.getByRole('button', { name: 'Update' }).click();
    await page.waitForFunction(async () => (await caches.keys()).includes('memois-test-next'), null, { timeout: 15000 });
  } finally {
    writeFileSync(swFile, original);
  }
});

await check('no horizontal overflow at 320px', async () => {
  await page.setViewportSize({ width: 320, height: 640 });
  for (const h of ['#/', '#/settings', '#/help', '#/news']) { await page.goto(BASE + h); await noOverflow(page); }
  const id = await page.evaluate(async () => (await (await fetch('api/recordings')).json()).find((x) => x.status === 'done')?.id);
  await page.goto(BASE + '#/r/' + id);
  await noOverflow(page);
  await shot(page, '16-detail-320');
});

// ---------- desktop ----------
const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone'] });
await signIn(desk, 'tok-laura');
const dpage = await desk.newPage();
dpage.on('pageerror', (e) => errors.push(e.message));
await dpage.goto(BASE);
await check('desktop: teammates see the recordings grouped by person', async () => {
  await dpage.locator('#tour').waitFor();
  await dpage.waitForTimeout(400);
  await shot(dpage, '17-tour-desktop');
  await dpage.keyboard.press('Escape');
  await dpage.locator('.group-title', { hasText: 'Victor Ramirez' }).waitFor();
  await dpage.locator('.item').first().click();
  assert.equal(await dpage.locator('#name').count(), 0, 'read-only title');
  assert.equal(await dpage.getByRole('button', { name: 'Delete' }).count(), 0, 'no delete');
});

await check('desktop: side rail, source choice and list/detail split', async () => {
  await dpage.goto(BASE + '#/');
  await dpage.click('#record-fab');
  await dpage.locator('#source').waitFor();
  await shot(dpage, '17b-source-desktop');
  await dpage.getByRole('button', { name: 'Microphone only' }).click();
  await dpage.waitForTimeout(2500);
  await dpage.keyboard.press('Tab'); // focus stays inside the recorder (shell is inert)
  assert.ok(await dpage.evaluate(() => document.activeElement.closest('#recorder') !== null));
  await dpage.getByRole('button', { name: 'Stop and save' }).click();
  await dpage.locator('.pane-list .item.is-active').waitFor();
  assert.ok(await dpage.locator('.pane-list').isVisible());
  assert.ok(await dpage.locator('.pane-detail .detail').isVisible());
  await shot(dpage, '18-split-desktop');
  await dpage.setViewportSize({ width: 768, height: 1024 });
  await noOverflow(dpage);
  await shot(dpage, '19-detail-768');
});

// Offline fetches fail on purpose in the offline check.
await check('no console errors', async () => assert.deepEqual(errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to fetch/.test(e)), []));

await browser.close();
api.kill(); web.close(); login.close(); aai.close(); xi.close();
rmSync(data, { recursive: true, force: true });
writeFileSync(`${OUT}/results.json`, JSON.stringify({ base: BASE, realAssemblyAI: !!KEY, results, errors }, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
