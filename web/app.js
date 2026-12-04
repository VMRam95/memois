import { db } from './db.js';
import { MODELS, DEFAULT_MODEL, upload, submit, fetchTranscript } from './aai.js';

const VERSION = '1.0.0';
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pad = (n) => String(n).padStart(2, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-device preferences. Storage can throw (private mode); the app keeps working with defaults.
const store = {
  get(k, d) { try { const v = localStorage.getItem('memois.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('memois.' + k, JSON.stringify(v)); } catch { /* defaults */ } },
};

const state = { recordings: [], q: '', changelog: [], installPrompt: null, waiting: null, listScroll: 0, page: null };
const polling = new Set();
let rec = null; // active recording session
let player = { id: null, el: null, url: null };

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const canNotify = () => 'Notification' in window;

const fmtDur = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};
const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const mb = (b) => `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} MB`;

const STATUS = {
  recording: ['Recording', 'live'],
  ready: ['Not transcribed', ''],
  uploading: ['Uploading…', 'busy'],
  processing: ['Transcribing…', 'busy'],
  done: ['Transcribed', 'ok'],
  failed: ['Failed', 'err'],
};
const chip = (r) => { const [label, kind] = STATUS[r.status] ?? STATUS.ready; return `<span class="chip ${kind ? 'chip-' + kind : ''}">${label}</span>`; };

function parseRoute() {
  const [, page = '', id = null] = (location.hash.slice(1) || '/').split('/');
  return { page, id };
}

// ---------- data ----------

async function load() {
  state.recordings = (await db.all()).sort((a, b) => b.createdAt - a.createdAt);
}

// Always patch the stored copy, so a rename and a finishing transcript never overwrite each other.
async function patch(id, changes) {
  const r = await db.get(id);
  if (!r) return null;
  Object.assign(r, changes);
  await db.put(r);
  await load();
  refresh();
  return r;
}

async function seal(r, recovered = false) {
  const chunks = await db.chunks(r.id);
  if (!chunks.length) { await db.remove(r.id); return false; }
  if (recovered) Object.assign(r, { durationMs: chunks.length * 1000, recovered: true });
  r.status = 'ready';
  await db.seal(r, new Blob(chunks, { type: r.mimeType }));
  return true;
}

// ---------- views ----------

function installCard() {
  if (isStandalone() || store.get('installDismissed', false) || !state.recordings.length) return '';
  if (!state.installPrompt && !isIOS()) return '';
  const body = state.installPrompt
    ? '<button class="btn btn-primary btn-small" type="button" data-action="install">Install</button>'
    : '<p class="hint">In Safari, tap <strong>Share</strong> and then <strong>Add to Home Screen</strong>.</p>';
  return `<aside class="card card-accent install-card" aria-label="Install Memois">
    <div><h2>Install Memois</h2><p>Open it from your Home Screen, full screen and offline.</p>${body}</div>
    <button class="icon-btn" type="button" data-action="dismiss-install" aria-label="Dismiss">×</button>
  </aside>`;
}

function listHtml(activeId) {
  if (!state.recordings.length) {
    return `<div class="empty"><h2>No recordings yet</h2><p>Tap <strong>Record</strong> to capture your first meeting. Everything stays on this device.</p><a class="btn btn-ghost btn-small" href="#/help">How it works</a></div>`;
  }
  const q = state.q.trim().toLowerCase();
  const items = q ? state.recordings.filter((r) => `${r.name} ${r.transcript?.text ?? ''}`.toLowerCase().includes(q)) : state.recordings;
  if (!items.length) return `<p class="empty-small">No recordings match “${esc(state.q)}”.</p>`;
  return `<ul class="list">${items.map((r) => `<li><a class="item${r.id === activeId ? ' is-active' : ''}" href="#/r/${r.id}"${r.id === activeId ? ' aria-current="page"' : ''}>
      <span class="item-name">${esc(r.name)}</span>
      <span class="item-meta">${fmtDate(r.createdAt)} · ${fmtDur(r.durationMs)}</span>${chip(r)}</a></li>`).join('')}</ul>`;
}

function notifyOffer(r) {
  if (!['uploading', 'processing'].includes(r.status)) return '';
  if (!canNotify()) {
    return isIOS() && !isStandalone() ? '<p class="hint">Install Memois on your Home Screen to get a notification when transcripts are ready.</p>' : '';
  }
  if (Notification.permission !== 'default' || store.get('notifyAsked', false)) return '';
  return `<aside class="card card-accent"><p>Want a notification when the transcript is ready?</p>
    <div class="row"><button class="btn btn-primary btn-small" type="button" data-action="notify-on">Notify me</button>
    <button class="btn btn-ghost btn-small" type="button" data-action="notify-no">No thanks</button></div></aside>`;
}

const speakerClass = (s) => 'spk-' + ((String(s).charCodeAt(0) || 0) % 5);

function transcriptHtml(r) {
  if (['uploading', 'processing'].includes(r.status)) {
    return '<p class="muted"><span class="spinner" aria-hidden="true"></span> Transcribing. You can leave this screen; Memois keeps checking.</p>';
  }
  if (r.status !== 'done') return '';
  const t = r.transcript;
  const body = t.utterances?.length
    ? `<ol class="utterances">${t.utterances.map((u) => `<li><p class="spk ${speakerClass(u.speaker)}">Speaker ${esc(u.speaker)} <time>${fmtDur(u.start)}</time></p><p>${esc(u.text)}</p></li>`).join('')}</ol>`
    : `<p>${esc(t.text) || '<span class="muted">No speech was detected.</span>'}</p>`;
  return `<section class="transcript" aria-labelledby="h-tr"><h2 id="h-tr">Transcript</h2>${body}</section>`;
}

function detailHtml(r) {
  const busy = ['uploading', 'processing'].includes(r.status);
  const transcribe = r.status === 'recording' ? ''
    : busy ? '<button class="btn btn-primary" type="button" disabled>Transcribing…</button>'
    : r.status === 'done' ? ''
    : `<button class="btn btn-primary" type="button" data-action="transcribe" data-id="${r.id}">${r.status === 'failed' ? 'Try again' : 'Transcribe'}</button>`;
  return `<article class="detail">
    <a class="back" href="#/"><span aria-hidden="true">‹</span> Recordings</a>
    <label class="sr-only" for="name">Recording name</label>
    <input class="title-input" id="name" data-id="${r.id}" value="${esc(r.name)}" maxlength="120" autocomplete="off">
    <p class="meta">${fmtDate(r.createdAt)} · ${fmtDur(r.durationMs)} ${chip(r)}${r.recovered ? ' <span class="chip">Recovered</span>' : ''}</p>
    ${r.status === 'recording' ? '<p class="muted">This recording is still in progress.</p>' : '<div id="player-slot"></div>'}
    <div class="actions">
      ${transcribe}
      <button class="btn btn-ghost" type="button" data-action="save-audio" data-id="${r.id}"${r.status === 'recording' ? ' disabled' : ''}>Save audio</button>
      ${r.status === 'done' ? `<button class="btn btn-ghost" type="button" data-action="share" data-id="${r.id}">Share transcript</button>` : ''}
      <button class="btn btn-ghost btn-danger" type="button" data-action="delete" data-id="${r.id}"${r.status === 'recording' ? ' disabled' : ''}>Delete</button>
    </div>
    ${r.status === 'failed' ? `<p class="error" role="alert">${esc(r.error)}</p>` : ''}
    ${notifyOffer(r)}
    ${transcriptHtml(r)}
  </article>`;
}

function viewRecordings(id) {
  const r = id && state.recordings.find((x) => x.id === id);
  const detail = r ? detailHtml(r)
    : id ? '<div class="placeholder"><p>This recording no longer exists.</p><a class="btn btn-ghost btn-small" href="#/">Back to recordings</a></div>'
    : '<div class="placeholder"><p>Select a recording to see its transcript.</p></div>';
  return `<div class="split" data-mode="${id ? 'detail' : 'list'}">
    <section class="pane-list" aria-labelledby="h-list">
      <header class="page-head"><h1 id="h-list">Recordings</h1>${navigator.onLine ? '' : '<span class="chip chip-warn">Offline</span>'}</header>
      ${installCard()}
      <div class="search" data-tour="search"><label class="sr-only" for="q">Search recordings</label>
        <input id="q" type="search" placeholder="Search by name or transcript" value="${esc(state.q)}" autocomplete="off" enterkeyhint="search"></div>
      <div id="list">${listHtml(id)}</div>
    </section>
    <section class="pane-detail" aria-label="Recording details">${detail}</section>
  </div>`;
}

function notifySettings() {
  if (!canNotify()) {
    return isIOS() && !isStandalone()
      ? '<p>On iPhone and iPad, notifications work once Memois is on your Home Screen (iOS 16.4 or later). See <strong>Install</strong> below.</p>'
      : '<p>This browser does not support notifications.</p>';
  }
  if (Notification.permission === 'denied') return '<p>Notifications are blocked for this site. Allow them in your browser or system settings.</p>';
  if (Notification.permission === 'granted' && store.get('notify', false)) {
    return `<p>On. You get a notification when a transcript is ready or a recording stops by itself.</p>
      <div class="row"><button class="btn btn-ghost btn-small" type="button" data-action="notify-test">Send a test</button>
      <button class="btn btn-ghost btn-small" type="button" data-action="notify-off">Turn off</button></div>`;
  }
  return '<p>Get a notification when a transcript is ready.</p><button class="btn btn-primary btn-small" type="button" data-action="notify-on">Turn on</button>';
}

function installSettings() {
  if (isStandalone()) return '<p>Memois is installed on this device.</p>';
  if (state.installPrompt) return '<p>Open Memois from your Home Screen, full screen and offline.</p><button class="btn btn-primary btn-small" type="button" data-action="install">Install Memois</button>';
  if (isIOS()) return '<ol class="steps"><li>Open Memois in <strong>Safari</strong>.</li><li>Tap <strong>Share</strong>.</li><li>Tap <strong>Add to Home Screen</strong>, then <strong>Add</strong>.</li></ol>';
  return '<p>Use your browser menu and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</p>';
}

function viewSettings() {
  const model = store.get('model', DEFAULT_MODEL);
  return `<div class="page">
    <header class="page-head"><h1>Settings</h1></header>
    <section class="card" aria-labelledby="h-tx"><h2 id="h-tx">Transcription</h2>
      <label class="label" for="key">AssemblyAI API key</label>
      <div class="row row-input"><input id="key" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" value="${esc(store.get('apiKey', ''))}" aria-describedby="key-hint">
        <button class="btn btn-ghost btn-small" type="button" data-action="toggle-key" aria-pressed="false">Show</button></div>
      <p class="hint" id="key-hint">Stored only on this device. A free <a href="https://www.assemblyai.com/" target="_blank" rel="noopener">AssemblyAI</a> account includes $50 of credit, around 185 hours.</p>
      <label class="label" for="model">Model</label>
      <select id="model">${Object.entries(MODELS).map(([id, m]) => `<option value="${id}"${id === model ? ' selected' : ''}>${m.label}</option>`).join('')}</select>
      <label class="check"><input type="checkbox" id="speakers"${store.get('speakerLabels', true) ? ' checked' : ''}> Identify speakers</label>
    </section>
    <section class="card" aria-labelledby="h-nt"><h2 id="h-nt">Notifications</h2>${notifySettings()}</section>
    <section class="card" aria-labelledby="h-in"><h2 id="h-in">Install</h2>${installSettings()}</section>
    <section class="card" aria-labelledby="h-st"><h2 id="h-st">Storage</h2>
      <p id="storage">Checking space…</p>
      <p class="hint">Recordings live only in this browser on this device and are not synced with Memois for Mac. Clearing this site's data deletes them, so save the audio of anything important.</p></section>
    <section class="card" aria-labelledby="h-gd"><h2 id="h-gd">Guides</h2>
      <div class="row"><button class="btn btn-ghost btn-small" type="button" data-action="tour">Replay the tour</button><a class="btn btn-ghost btn-small" href="#/help">Open guides</a></div></section>
    <p class="version">Memois web ${VERSION}</p>
  </div>`;
}

const GUIDES = [
  ['Record a meeting', `<ol class="steps"><li>Tap <strong>Record</strong>. The first time, allow the microphone.</li>
    <li>Place the phone near the people talking, screen up.</li>
    <li>Keep Memois open. The screen stays on while you record. On iPhone, locking the phone or switching apps can pause the microphone.</li>
    <li>Tap <strong>Stop and save</strong>. Audio is saved every second, so a crash only loses the last moment.</li></ol>
    <p>If Memois hears nothing for a while, it warns you on the recording screen.</p>`],
  ['Transcribe and share', `<ol class="steps"><li>Add your AssemblyAI API key in <a href="#/settings">Settings</a>.</li>
    <li>Open a recording and tap <strong>Transcribe</strong>.</li>
    <li>You can leave the screen. The transcript appears when it is ready, with who said what.</li>
    <li>Use <strong>Share transcript</strong> to send it, or <strong>Save audio</strong> to keep the file.</li></ol>
    <p>Universal-3.5 Pro is the most accurate. Universal-2 is cheaper and covers 99 languages.</p>`],
  ['Install on your phone', `<p><strong>iPhone and iPad:</strong> open Memois in Safari, tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>.</p>
    <p><strong>Android:</strong> tap <strong>Install</strong> in Memois, or open the Chrome menu and choose <strong>Install app</strong>.</p>
    <p><strong>Computer:</strong> in Chrome or Edge, use the install icon in the address bar.</p>`],
  ['Notifications', `<p>Turn them on in <a href="#/settings">Settings</a>. On iPhone they need iOS 16.4 or later and Memois installed on the Home Screen.</p>
    <p>Memois checks transcripts while it is open or recently in the background. If your phone suspends it, you will see the result the next time you open it.</p>`],
  ['Your data and privacy', `<p>Recordings and transcripts stay in this browser on this device. Audio is sent to AssemblyAI only when you tap <strong>Transcribe</strong>, with your own API key.</p>
    <p>Nothing is synced with Memois for Mac yet. Save the audio or share the transcript to keep a copy elsewhere.</p>`],
  ['Working offline', `<p>Once opened, Memois works without a connection: you can record and read transcripts. Transcribing needs a connection. If it drops while transcribing, Memois carries on when you are back online.</p>`],
];

function viewHelp() {
  return `<div class="page">
    <header class="page-head"><h1>Help</h1></header>
    <div class="row"><button class="btn btn-primary btn-small" type="button" data-action="tour">Take the tour</button><a class="btn btn-ghost btn-small" href="#/news">What's new</a></div>
    <div class="guides">${GUIDES.map(([title, body]) => `<details class="card"><summary>${title}</summary><div class="guide-body">${body}</div></details>`).join('')}</div>
    <p class="version">Memois web ${VERSION}. Prefer the Mac? <a href="https://github.com/arturogj92/memois/releases/latest" target="_blank" rel="noopener">Download Memois for macOS</a>.</p>
  </div>`;
}

function viewNews() {
  const entries = state.changelog.length ? state.changelog.map((e) => `<article class="card news">
      <p class="news-meta"><span class="chip chip-ok">v${esc(e.version)}</span> <time datetime="${esc(e.date)}">${new Date(e.date + 'T12:00').toLocaleDateString(undefined, { dateStyle: 'long' })}</time></p>
      <h2>${esc(e.title)}</h2>
      <ul>${e.items.map((i) => `<li><strong>${esc(i.title)}.</strong> ${esc(i.text)}</li>`).join('')}</ul></article>`).join('')
    : '<p class="muted">Release notes are not available right now.</p>';
  return `<div class="page"><header class="page-head"><h1>What's new</h1></header>${entries}</div>`;
}

// ---------- rendering ----------

function attachPlayer(id) {
  const slot = $('#player-slot');
  if (!slot) return;
  if (player.id !== id) {
    if (player.url) URL.revokeObjectURL(player.url);
    const el = document.createElement('audio');
    el.controls = true;
    el.preload = 'metadata';
    el.className = 'player';
    el.setAttribute('aria-label', 'Recording audio');
    player = { id, el, url: null };
    db.audio(id).then((blob) => {
      if (player.id !== id || !blob) return;
      player.url = URL.createObjectURL(blob);
      el.src = player.url;
    });
  }
  slot.replaceWith(player.el); // re-inserted in the same task, so playback is not interrupted
}

function draw() {
  const { page, id } = parseRoute();
  const tab = page === 'r' ? '' : page;
  $('#view').innerHTML = page === 'settings' ? viewSettings() : page === 'help' ? viewHelp() : page === 'news' ? viewNews() : viewRecordings(page === 'r' ? id : null);
  document.body.dataset.page = page || 'home';
  document.querySelectorAll('[data-tab]').forEach((a) => {
    if ((a.dataset.tab === 'home' ? '' : a.dataset.tab) === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  $('#record-fab').hidden = !!rec || !['', 'r'].includes(page);
  attachPlayer(page === 'r' ? id : null);
  if (page === 'news') markNewsSeen();
  if (page === 'settings') navigator.storage?.estimate?.().then((e) => { const el = $('#storage'); if (el) el.textContent = `Using ${mb(e.usage)} of about ${mb(e.quota)} available on this device.`; });
  const title = { settings: 'Settings', help: 'Help', news: "What's new" }[page];
  document.title = title ? `${title} · Memois` : 'Memois';
}

// Background updates must not steal focus or wipe what the user is typing.
function refresh() {
  const a = document.activeElement;
  if (a?.id === 'q') {
    const { id } = parseRoute();
    $('#list').innerHTML = listHtml(id);
    const r = id && state.recordings.find((x) => x.id === id);
    if (r) { $('.pane-detail').innerHTML = detailHtml(r); attachPlayer(id); }
    return;
  }
  if (a && a.closest('#view') && a.matches('input, select, textarea')) { refresh.pending = true; return; }
  draw();
}

function onNav() {
  const prev = state.page;
  const { page } = parseRoute();
  if (prev === '') state.listScroll = scrollY;
  state.page = page;
  draw();
  if (!$('#tour').hidden) return;
  $('#view').focus({ preventScroll: true });
  scrollTo(0, page === '' ? state.listScroll : 0);
}

// ---------- toast & banners ----------

let toastTimer;
function toast(msg, link) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${link ? ` <a href="${esc(link.href)}">${esc(link.label)}</a>` : ''}`;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), link ? 7000 : 4000);
}

function markNewsSeen() {
  const latest = state.changelog[0]?.version;
  if (latest) store.set('seenVersion', latest);
  updateDot();
}
function updateDot() {
  const latest = state.changelog[0]?.version;
  $('#news-dot').hidden = !latest || store.get('seenVersion', null) === latest;
}

// ---------- recording ----------

async function startRecording() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return toast('Recording needs a secure (https) connection and an up-to-date browser.');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    return toast(err.name === 'NotAllowedError' ? 'Microphone access was denied. Allow it in your browser settings and try again.' : `Could not use the microphone: ${err.message}`);
  }
  const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const now = new Date();
  const r = { id: crypto.randomUUID(), createdAt: now.getTime(), name: `Meeting ${fmtDate(now)}`, durationMs: 0, mimeType: mr.mimeType || mimeType || 'audio/webm', status: 'recording', transcript: null };
  await db.put(r);
  rec = { mr, stream, r, seq: 0, startedAt: performance.now(), pending: Promise.resolve(), lastSound: performance.now() };
  mr.ondataavailable = (ev) => {
    if (!ev.data.size) return;
    const seq = rec.seq++;
    rec.pending = rec.pending.then(() => db.putChunk(r.id, seq, ev.data));
  };
  stream.getAudioTracks()[0]?.addEventListener('ended', () => stopRecording('The microphone stopped, maybe another app took it. What was recorded is saved.'));
  mr.start(1000);
  openRecorder();
}

function openRecorder() {
  $('#recorder').hidden = false;
  $('.shell').inert = true;
  $('#record-fab').hidden = true;
  $('#rec-hint').classList.remove('is-warn');
  $('#rec-hint').textContent = 'Keep Memois open while you record. The screen stays on.';
  $('#recorder .btn-stop').focus();
  keepAwake();
  try {
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    ctx.createMediaStreamSource(rec.stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const fill = $('#rec-level');
    rec.ctx = ctx;
    const tick = () => {
      if (!rec) return;
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      if (rms > 0.01) rec.lastSound = performance.now();
      fill.style.transform = `scaleX(${Math.min(1, rms * 5).toFixed(3)})`;
      rec.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch { /* the meter is optional */ }
  rec.timer = setInterval(() => {
    $('#rec-time').textContent = fmtDur(performance.now() - rec.startedAt);
    const silent = performance.now() - rec.lastSound > 10000;
    const hint = $('#rec-hint');
    hint.classList.toggle('is-warn', silent);
    hint.textContent = silent ? 'No sound for 10 seconds. Check that the microphone is not covered or muted.' : 'Keep Memois open while you record. The screen stays on.';
  }, 500);
}

async function keepAwake() {
  try { if (rec) rec.wake = await navigator.wakeLock?.request('screen'); } catch { /* not supported or not allowed */ }
}

async function endSession() {
  const cur = rec;
  if (cur.mr.state !== 'inactive') await new Promise((res) => { cur.mr.addEventListener('stop', res, { once: true }); cur.mr.stop(); });
  cur.stream.getTracks().forEach((t) => t.stop());
  clearInterval(cur.timer);
  cancelAnimationFrame(cur.raf);
  cur.ctx?.close();
  cur.wake?.release().catch(() => {});
  await cur.pending;
  rec = null;
  $('#recorder').hidden = true;
  $('.shell').inert = false;
  $('#rec-time').textContent = '0:00';
  return cur;
}

async function stopRecording(reason) {
  if (!rec || rec.stopping) return;
  rec.stopping = true;
  const cur = await endSession();
  const r = cur.r;
  r.durationMs = Math.round(performance.now() - cur.startedAt);
  const saved = await seal(r);
  await load();
  if (!saved) { draw(); return toast('Nothing was recorded.'); }
  navigator.storage?.persist?.();
  location.hash = '#/r/' + r.id;
  draw();
  toast(reason || 'Recording saved.');
  if (reason && document.visibilityState === 'hidden') notify('Recording stopped', reason, r.id);
}

async function discardRecording() {
  if (!rec || rec.stopping || !confirm('Discard this recording? The audio will be deleted.')) return;
  rec.stopping = true;
  const cur = await endSession();
  await db.remove(cur.r.id);
  await load();
  draw();
  $('#record-fab').focus();
  toast('Recording discarded.');
}

// ---------- transcription ----------

async function transcribe(id) {
  const key = store.get('apiKey', '').trim();
  if (!key) {
    toast('Add your AssemblyAI API key first.');
    location.hash = '#/settings';
    return;
  }
  if (!navigator.onLine) return toast('You are offline. Transcribe when you are back online.');
  const model = store.get('model', DEFAULT_MODEL);
  await patch(id, { status: 'uploading', error: null, model });
  try {
    const url = await upload(await db.audio(id), key);
    const transcriptId = await submit(url, key, model, store.get('speakerLabels', true));
    const r = await patch(id, { status: 'processing', transcriptId });
    if (r) poll(r);
  } catch (err) {
    await patch(id, { status: 'failed', error: err.api ? err.message : 'Upload failed. Check your connection and try again.' });
  }
}

async function poll(r) {
  if (polling.has(r.id)) return;
  polling.add(r.id);
  const key = store.get('apiKey', '').trim();
  try {
    for (;;) {
      const t = await fetchTranscript(r.transcriptId, key);
      if (t.status === 'completed') {
        const done = await patch(r.id, {
          status: 'done',
          transcript: { text: t.text ?? '', model: t.speech_model_used ?? null, utterances: (t.utterances ?? []).map((u) => ({ speaker: u.speaker, text: u.text, start: u.start })) },
        });
        if (done) transcriptReady(done);
        return;
      }
      if (t.status === 'error') { await patch(r.id, { status: 'failed', error: t.error || 'Transcription failed.' }); return; }
      await sleep(3000);
      if (!(await db.get(r.id))) return; // deleted meanwhile
    }
  } catch (err) {
    if (err.api) await patch(r.id, { status: 'failed', error: err.message });
    // Network errors keep the recording in "Transcribing" and resume when back online.
  } finally {
    polling.delete(r.id);
  }
}

function resumePolling() {
  if (!navigator.onLine) return;
  state.recordings.filter((r) => r.status === 'processing' && r.transcriptId).forEach(poll);
}

function transcriptReady(r) {
  if (document.visibilityState === 'visible') {
    if (parseRoute().id !== r.id) toast(`Transcript ready: ${r.name}`, { href: '#/r/' + r.id, label: 'Open' });
  } else {
    notify('Transcript ready', r.name, r.id);
  }
}

// ---------- notifications ----------

async function notify(title, body, id) {
  if (!store.get('notify', false) || !canNotify() || Notification.permission !== 'granted') return;
  const opts = { body, icon: 'icons/icon-192.png', tag: id || 'memois', data: { url: id ? './#/r/' + id : './' } };
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) reg.showNotification(title, opts);
  else new Notification(title, opts);
}

async function enableNotifications() {
  store.set('notifyAsked', true);
  if (!canNotify()) return refresh();
  const p = await Notification.requestPermission();
  store.set('notify', p === 'granted');
  toast(p === 'granted' ? 'Notifications are on.' : 'Notifications were not allowed.');
  refresh();
}

// ---------- tour ----------

const TOUR = [
  { el: '#record-fab', title: 'Record a meeting', text: "Tap Record to capture a meeting with your phone's microphone. Audio is saved every second." },
  { el: '[data-tour=search]', title: 'Find anything', text: 'Search recordings by name or by any word in their transcript.' },
  { el: '[data-tab=settings]', title: 'Add your AssemblyAI key', text: 'Transcription uses your own AssemblyAI key. Add it once in Settings.' },
  { el: '[data-tab=news]', title: "What's new", text: 'After each update, a dot here tells you what changed.' },
  { el: '[data-tab=help]', title: 'Guides', text: 'Short guides live in Help, and you can replay this tour from there.' },
];
let tourIndex = -1;

async function startTour() {
  if (rec) return;
  if (parseRoute().page !== '') {
    const changed = new Promise((res) => addEventListener('hashchange', res, { once: true }));
    location.hash = '#/';
    await changed;
  }
  $('.shell').inert = true;
  showStep(0);
}

function showStep(i) {
  const visible = TOUR.filter((s) => document.querySelector(s.el)?.getClientRects().length);
  if (i >= visible.length) return endTour();
  tourIndex = i;
  const target = document.querySelector(visible[i].el);
  target.scrollIntoView({ block: 'nearest' });
  const b = target.getBoundingClientRect();
  const P = 6;
  Object.assign($('#tour-spot').style, { left: `${b.left - P}px`, top: `${b.top - P}px`, width: `${b.width + P * 2}px`, height: `${b.height + P * 2}px` });
  $('#tour-step').textContent = `${i + 1} of ${visible.length}`;
  $('#tour-title').textContent = visible[i].title;
  $('#tour-text').textContent = visible[i].text;
  $('#tour-next').textContent = i === visible.length - 1 ? 'Done' : 'Next';
  $('#tour').hidden = false;
  const card = $('#tour-card');
  const c = card.getBoundingClientRect();
  const below = b.bottom + 16 + c.height < innerHeight;
  card.style.top = `${below ? b.bottom + 16 : Math.max(12, b.top - 16 - c.height)}px`;
  card.style.left = `${Math.min(Math.max(12, b.left + b.width / 2 - c.width / 2), innerWidth - c.width - 12)}px`;
  $('#tour-next').focus();
}

function endTour() {
  tourIndex = -1;
  $('#tour').hidden = true;
  $('.shell').inert = !!rec;
  store.set('toured', true);
  $('#view').focus({ preventScroll: true });
}

// ---------- install & updates ----------

async function install() {
  const p = state.installPrompt;
  if (!p) return;
  p.prompt();
  const { outcome } = await p.userChoice;
  state.installPrompt = null;
  if (outcome !== 'accepted') toast('You can install Memois later from Settings.');
  refresh();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const check = () => {
      if (reg.waiting && navigator.serviceWorker.controller) { state.waiting = reg.waiting; $('#update').hidden = false; }
    };
    check();
    reg.addEventListener('updatefound', () => reg.installing?.addEventListener('statechange', check));
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && reg.update().catch(() => {}));
  }).catch(() => { /* the app still works online */ });
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (state.waiting && !reloading) { reloading = true; location.reload(); }
  });
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.navigate) location.href = e.data.navigate; });
}

// ---------- events ----------

const actions = {
  record: startRecording,
  stop: () => stopRecording(),
  discard: discardRecording,
  transcribe: (el) => transcribe(el.dataset.id),
  async 'save-audio'(el) {
    const r = state.recordings.find((x) => x.id === el.dataset.id);
    const blob = await db.audio(el.dataset.id);
    if (!r || !blob) return toast('The audio file is missing.');
    const ext = r.mimeType.includes('mp4') ? 'm4a' : 'webm';
    const file = new File([blob], `${r.name.replace(/[\\/:*?"<>|]+/g, '-')}.${ext}`, { type: blob.type });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: r.name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },
  async share(el) {
    const r = state.recordings.find((x) => x.id === el.dataset.id);
    const t = r.transcript;
    const text = `${r.name}\n\n${t.utterances?.length ? t.utterances.map((u) => `Speaker ${u.speaker}: ${u.text}`).join('\n\n') : t.text}`;
    if (navigator.share) {
      try { await navigator.share({ title: r.name, text }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(text); toast('Transcript copied.'); } catch { toast('Could not copy the transcript.'); }
  },
  async delete(el) {
    if (!confirm('Delete this recording and its transcript? This cannot be undone.')) return;
    await db.remove(el.dataset.id);
    await load();
    location.hash = '#/';
    toast('Recording deleted.');
  },
  'notify-on': enableNotifications,
  'notify-no': () => { store.set('notifyAsked', true); refresh(); },
  'notify-off': () => { store.set('notify', false); refresh(); },
  'notify-test': () => notify('Memois', 'Notifications are working.', null),
  'toggle-key'(el) {
    const input = $('#key');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    el.textContent = show ? 'Hide' : 'Show';
    el.setAttribute('aria-pressed', String(show));
  },
  install,
  'dismiss-install': () => { store.set('installDismissed', true); refresh(); },
  tour: startTour,
  'tour-next': () => showStep(tourIndex + 1),
  'tour-end': endTour,
  update() {
    if (rec) return toast('Finish the recording first, then update.');
    state.waiting?.postMessage('skipWaiting');
  },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (el && !el.disabled) actions[el.dataset.action]?.(el, e);
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'q') { state.q = e.target.value; $('#list').innerHTML = listHtml(parseRoute().id); }
  if (e.target.id === 'key') store.set('apiKey', e.target.value.trim());
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'model') store.set('model', t.value);
  if (t.id === 'speakers') store.set('speakerLabels', t.checked);
  if (t.id === 'name') patch(t.dataset.id, { name: t.value.trim() || 'Untitled meeting' });
});

document.addEventListener('focusout', () => {
  if (refresh.pending) setTimeout(() => { refresh.pending = false; refresh(); });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#tour').hidden) endTour();
});

addEventListener('resize', () => { if (!$('#tour').hidden) showStep(tourIndex); });
addEventListener('hashchange', onNav);
addEventListener('online', () => { refresh(); resumePolling(); });
addEventListener('offline', refresh);
addEventListener('beforeunload', (e) => { if (rec) e.preventDefault(); });
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installPrompt = e; refresh(); });
addEventListener('appinstalled', () => { state.installPrompt = null; toast('Memois is installed.'); refresh(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (rec) keepAwake();
  resumePolling();
});

// ---------- start ----------

async function init() {
  await load();
  let recovered = 0;
  for (const r of state.recordings) {
    if (r.status === 'recording' && (await seal(r, true))) recovered++;
    else if (r.status === 'uploading') await db.put({ ...r, status: 'failed', error: 'The upload was interrupted. Try again.' });
  }
  await load();
  state.page = parseRoute().page;
  draw();
  if (recovered) toast(recovered === 1 ? 'Recovered an unfinished recording.' : `Recovered ${recovered} unfinished recordings.`);
  registerServiceWorker();
  resumePolling();
  fetch('changelog.json').then((r) => r.json()).then((c) => { state.changelog = c; updateDot(); if (parseRoute().page === 'news') draw(); }).catch(() => {});
  if (!store.get('toured', false)) startTour();
}

init();
