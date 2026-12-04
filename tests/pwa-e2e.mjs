// End-to-end check of the mobile PWA (web/) in headless Chromium with a fake microphone.
//
//   python3 -m http.server 8787 --bind 127.0.0.1 --directory web &
//   npm i --no-save playwright && BASE_URL=http://127.0.0.1:8787/ node tests/pwa-e2e.mjs
//
// Optional env: SPEECH_WAV (audio fed to the fake mic), AAI_KEY (real AssemblyAI call; otherwise mocked),
// CHROME_PATH (Chromium executable), OUT (screenshot folder, default artifacts/mobile-pwa),
// WEB_DIR (served folder, when the script runs from elsewhere).
import { chromium } from 'playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8787/';
const OUT = process.env.OUT ?? 'artifacts/mobile-pwa';
const KEY = process.env.AAI_KEY;
mkdirSync(OUT, { recursive: true });

const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'];
if (process.env.SPEECH_WAV) args.push(`--use-file-for-fake-audio-capture=${process.env.SPEECH_WAV}`);
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args });
const results = [];
const errors = [];
const check = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }); console.log('ok  ', name); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log('FAIL', name, '-', e.message.split('\n')[0]); }
};
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` });
const noOverflow = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'horizontal overflow');

function mockAssemblyAI(context) {
  let polls = 0;
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  return context.route('https://api.assemblyai.com/**', (route) => {
    const req = route.request();
    const json = (body, status = 200) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.headers().authorization === 'bad-key') return json({ error: 'Invalid API key' }, 401);
    if (req.url().endsWith('/upload')) return json({ upload_url: 'https://cdn.assemblyai.com/upload/mock' });
    if (req.method() === 'POST') return json({ id: 'mock-1', status: 'queued' });
    return json(++polls < 2 ? { id: 'mock-1', status: 'processing' } : {
      id: 'mock-1', status: 'completed', text: 'Good morning everyone. Sounds good.', speech_model_used: 'universal-3-5-pro',
      utterances: [{ speaker: 'A', text: "Good morning everyone. Let's review the launch plan.", start: 0, end: 4000 }, { speaker: 'B', text: 'Sounds good. Notifications are ready.', start: 4200, end: 8000 }],
    });
  });
}

// ---------- phone (Android Chrome profile) ----------
const phone = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  permissions: ['microphone', 'notifications'],
});
if (!KEY) await mockAssemblyAI(phone);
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

await check('settings: API key, notifications on, storage', async () => {
  await page.click('[data-tab=settings]');
  await page.fill('#key', KEY ?? 'mock-key');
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
  assert.ok(await page.locator('audio.player').count());
  await shot(page, '06-detail-ready-mobile');
});

await check('transcribe and show the transcript with speakers', async () => {
  await page.getByRole('button', { name: 'Transcribe' }).click();
  await page.getByRole('button', { name: 'Transcribing…' }).waitFor();
  await shot(page, '07-transcribing-mobile');
  await page.locator('.utterances li').first().waitFor({ timeout: 120000 });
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
  await page.getByText('Memois on your phone').waitFor();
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

await check('works offline after the first visit', async () => {
  await phone.setOffline(true);
  await page.goto(BASE + '#/');
  await page.getByText('Offline', { exact: true }).waitFor();
  assert.equal(await page.locator('.item').count(), 1);
  await shot(page, '12-offline-mobile');
  await phone.setOffline(false);
});

await check('bad API key shows a recoverable error', async () => {
  if (KEY) await mockAssemblyAI(phone);
  await page.click('[data-tab=settings]');
  await page.fill('#key', 'bad-key');
  await page.click('[data-tab=home]');
  await page.click('#record-fab');
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Stop and save' }).click();
  await page.getByRole('button', { name: 'Transcribe' }).click();
  await page.getByText('AssemblyAI rejected the API key').waitFor();
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  await shot(page, '13-error-mobile');
});

await check('unfinished recording is recovered after a crash', async () => {
  const p2 = await phone.newPage();
  await p2.goto(BASE);
  await p2.click('#record-fab');
  await p2.waitForTimeout(3500);
  await p2.close({ runBeforeUnload: false });
  await page.reload();
  await page.getByText('Recovered an unfinished recording.').waitFor();
  await page.getByText('Recovered', { exact: true }).count();
  assert.equal(await page.locator('.item').count(), 3);
  await shot(page, '14-recovered-mobile');
});

await check('update banner appears for a new service worker', async () => {
  // Service worker update checks bypass Playwright routing, so a new version is written to disk and restored.
  const swFile = process.env.WEB_DIR ? `${process.env.WEB_DIR}/sw.js` : new URL('../web/sw.js', import.meta.url);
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
  const id = await page.evaluate(async () => (await new Promise((res) => { const r = indexedDB.open('memois'); r.onsuccess = () => r.result.transaction('recordings').objectStore('recordings').getAll().onsuccess = (e) => res(e.target.result); })).find((x) => x.status === 'done')?.id);
  await page.goto(BASE + '#/r/' + id);
  await noOverflow(page);
  await shot(page, '16-detail-320');
});

// ---------- desktop ----------
const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const dpage = await desk.newPage();
dpage.on('pageerror', (e) => errors.push(e.message));
await dpage.goto(BASE);
await check('desktop: side rail, tour and list/detail split', async () => {
  await dpage.locator('#tour').waitFor();
  await dpage.waitForTimeout(400);
  await shot(dpage, '17-tour-desktop');
  await dpage.keyboard.press('Escape');
  await dpage.click('#record-fab');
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

// The 401 comes from the deliberate bad-key check.
await check('no console errors', async () => assert.deepEqual(errors.filter((e) => !e.includes('status of 401')), []));

await browser.close();
writeFileSync(`${OUT}/results.json`, JSON.stringify({ base: BASE, realAssemblyAI: !!KEY, results, errors }, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
