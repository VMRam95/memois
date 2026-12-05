import { db } from './db.js';
import { api } from './api.js';
import { orb } from './orb.js';
import { createPlayer } from './player.js';
import { startLive } from './live.js';
import { living } from './living.js';
import { t, tn, tErr, lang, locale, setLang, translateStatic } from './i18n.js';

const VERSION = '2.2.0';
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pad = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// Per-device preferences. Storage can throw (private mode); the app keeps working with defaults.
const store = {
  get(k, d) { try { const v = localStorage.getItem('notes.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('notes.' + k, JSON.stringify(v)); } catch { /* defaults */ } },
};

// recordings = this device's outbox (IndexedDB, not uploaded yet) + the team's recordings on the server.
// full = complete recordings (transcript, notes, live segments) for the ones that were opened.
const state = {
  recordings: [], server: [], me: null, notesEnabled: true, full: {}, q: '', f: store.get('filters', { who: '', when: '', status: '' }), pg: 1, dq: '', tab: 'notes',
  changelog: [], notifs: { items: [], seenAt: Date.now() }, upPct: {}, prefs: { live: true, transcript: true, release: true }, tokens: null, installPrompt: null, waiting: null, listScroll: 0, page: null,
  actaPane: 'transcript', actaSeen: {},
};
const uploading = new Set();
const audioCache = new Map(); // id -> Blob downloaded from the server
let rec = null; // active recording session
let player = { id: null, p: null, url: null };
let watch = null; // { id, es }: live updates of the open recording

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMobile = () => isIOS() || /android|mobile/i.test(navigator.userAgent);
// Device sound = what a tab or screen shares (getDisplayMedia). Offered wherever the browser has it: today, computers.
const canRecordSystem = () => !!navigator.mediaDevices?.getDisplayMedia;
const mine = (r) => r.local || r.owner === state.me;
// The name on the person's TMF account (as Matrix shows it); the email only for someone who never signed in.
const personName = (email) => state.people?.[email] || (email || '').split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const initials = (email) => personName(email).split(' ').map((w) => w[0]).join('').slice(0, 2) || '··';
const canNotify = () => 'Notification' in window;

const fmtDur = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};
const fmtSpan = (ms) => { const m = Math.round((ms || 0) / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
const fmtTime = (t) => new Date(t).toLocaleTimeString(locale, { timeStyle: 'short' });
const fmtDate = (t) => new Date(t).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
const mb = (b) => (b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} MB`);
const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  const f = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  return s < 60 ? f.format(-s, 'second') : s < 3600 ? f.format(-Math.round(s / 60), 'minute') : s < 86400 ? f.format(-Math.round(s / 3600), 'hour') : fmtDate(t);
};
const fmtMime = (m = '') => {
  const [type, codecs] = m.split(';');
  const kind = { 'audio/webm': 'WebM', 'audio/mp4': 'MP4 (M4A)', 'audio/ogg': 'Ogg', 'audio/mpeg': 'MP3', 'audio/wav': 'WAV' }[type.trim()] ?? type;
  const codec = /codecs=([\w.]+)/.exec(codecs ?? '')?.[1];
  return codec ? `${kind} · ${codec === 'opus' ? 'Opus' : codec}` : kind;
};
const langName = (code) => { try { return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code; } catch { return code; } };
const MODEL_NAMES = { scribe_v3: 'ElevenLabs Scribe v3', scribe_v2: 'ElevenLabs Scribe v2', 'universal-3-5-pro': 'AssemblyAI Universal-3.5 Pro', 'universal-2': 'AssemblyAI Universal-2' };

// Highlights q inside text (case-insensitive); everything else escaped.
const hl = (text, q) => {
  const t = String(text ?? '');
  if (!q) return esc(t);
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  let out = '', last = 0;
  for (const m of t.matchAll(re)) { out += esc(t.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`; last = m.index + m[0].length; }
  return out + esc(t.slice(last));
};
const has = (text, q) => !q || norm(text).includes(norm(q));
const snippet = (text, q) => {
  const i = norm(text).indexOf(norm(q));
  if (i < 0) return '';
  const from = Math.max(0, i - 50);
  return (from ? '…' : '') + text.slice(from, i + q.length + 70) + (i + q.length + 70 < text.length ? '…' : '');
};

const STATUS = {
  live: [t('Live'), 'live'],
  interrupted: [t('Interrupted'), 'warn'],
  recording: [t('Recording'), 'live'],
  pending: [t('Waiting to upload'), 'warn'],
  uploading: [t('Uploading…'), 'busy'],
  uploaded: [t('Not transcribed'), ''],
  processing: [t('Transcribing…'), 'busy'],
  done: [t('Transcribed'), 'ok'],
  failed: [t('Failed'), 'err'],
};
const ic = (name, cls = '') => `<svg class="ic${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const chip = (r) => {
  const [label, kind] = STATUS[r.status] ?? ['', ''];
  const pct = progressPct(r);
  return `<span class="chip ${kind ? 'chip-' + kind : ''}">${kind === 'live' ? '<i class="live" aria-hidden="true"></i>' : ''}${label}${pct === null ? '' : ` <span class="pct" data-pct="${r.id}">${pct}%</span>`}</span>`;
};
// Upload: real bytes sent. Transcription: ElevenLabs reports no progress for a file, so it is estimated.
// ponytail: about 20 s plus 8 % of the audio length, held at 95 % until the server says done.
function progressPct(r) {
  if (r.status === 'uploading') return state.upPct[r.id] ?? 0;
  if (r.status !== 'processing' || !r.processingAt) return null;
  return Math.max(1, Math.min(95, Math.floor(((Date.now() - r.processingAt) / (20_000 + (r.durationMs || 0) * 0.08)) * 100)));
}
function paintPct() {
  document.querySelectorAll('[data-pct]').forEach((el) => {
    const r = state.recordings.find((x) => x.id === el.dataset.pct);
    const v = r ? progressPct({ ...r, ...(state.full[r.id] ?? {}) }) : null;
    if (v === null) return;
    if (el.tagName === 'PROGRESS') el.value = v; else el.textContent = v + '%';
  });
}
setInterval(paintPct, 1000);

function parseRoute() {
  const [, page = '', id = null] = (location.hash.slice(1) || '/').split('/');
  return { page, id };
}

// ---------- data ----------

const liveParts = (r) => (r.live?.segments ?? []).flatMap((s) => s.parts);
const partsOf = (r) => (r.transcript?.utterances?.length ? r.transcript.utterances : liveParts(r));

// Offline keeps the last team list; local recordings always show.
async function load({ remote = true } = {}) {
  if (remote && navigator.onLine) {
    try {
      if (!state.me) {
        const me = await api.me();
        state.me = me.email;
        state.notesEnabled = me.notesEnabled;
        if (me.prefs) state.prefs = me.prefs;
        state.people = me.people ?? {};
        state.prices = me.prices ?? {};
        paintAccount();
      }
      state.server = await api.list();
    } catch { /* offline or server down: keep the last list */ }
  }
  const local = (await db.all()).map((r) => ({ ...r, local: true, owner: state.me }));
  const ids = new Set(local.map((r) => r.id));
  state.recordings = [...local, ...state.server.filter((r) => !ids.has(r.id))].sort((a, b) => b.createdAt - a.createdAt);
}

// Local outbox entries only. Always patch the stored copy, so two updates never overwrite each other.
async function patch(id, changes) {
  const r = await db.get(id);
  if (!r) return null;
  Object.assign(r, changes);
  await db.put(r);
  await load({ remote: false });
  refresh();
  return r;
}

// A recording from the server (full or list shape) replaces our copy.
function merge(r) {
  if ('notes' in r) state.full[r.id] = r; // the full shape; list entries carry no notes field
  const lite = { ...r, live: undefined, text: r.transcript?.text ?? liveParts(r).map((p) => p.text).join(' ') };
  const i = state.server.findIndex((x) => x.id === r.id);
  if (i >= 0) state.server[i] = { ...state.server[i], ...lite };
  else state.server.unshift(lite);
  return load({ remote: false }).then(refresh);
}

async function seal(r, recovered = false) {
  const chunks = await db.chunks(r.id);
  if (!chunks.length) { await db.remove(r.id); return false; }
  if (recovered) Object.assign(r, { durationMs: chunks.length * 1000, recovered: true });
  r.status = 'pending';
  await db.seal(r, new Blob(chunks, { type: r.mimeType }));
  return true;
}

// Moves a finished recording from this device to the team server, which transcribes it straight away.
// The local copy is deleted only after the server has it.
async function uploadLocal(id) {
  if (uploading.has(id) || !navigator.onLine) return;
  uploading.add(id);
  try {
    const r = await patch(id, { status: 'uploading', error: null });
    if (!r) return;
    const blob = await db.audio(id);
    const saved = await api.upload(r, blob, (k) => { state.upPct[id] = Math.round(k * 100); paintPct(); });
    audioCache.set(id, Promise.resolve(blob));
    await db.remove(id);
    await merge(saved);
    moveHost();
  } catch (err) {
    await patch(id, { status: 'pending', error: err.api ? err.message : t('Upload failed. Notes retries when you are back online.') });
  } finally {
    uploading.delete(id);
    delete state.upPct[id];
  }
}

function uploadPending() {
  state.recordings.filter((r) => r.local && r.status === 'pending').forEach((r) => uploadLocal(r.id));
}

// ---------- list ----------

function installCard() {
  if (isStandalone() || store.get('installDismissed', false) || !state.recordings.length) return '';
  if (!state.installPrompt && !isIOS()) return '';
  const body = state.installPrompt
    ? `<button class="btn btn-primary btn-small" type="button" data-action="install">${t('Install')}</button>`
    : `<p class="hint">${t('In Safari, tap <strong>Share</strong>, <strong>View more</strong> and <strong>Add to Home Screen</strong>, with <strong>Open as Web App</strong> on.')}</p>`;
  return `<aside class="card card-accent install-card" aria-label="${t('Install Notes')}">
    <div><h2>${t('Install Notes')}</h2><p>${t('Open it from your Home Screen, full screen and offline.')}</p>${body}</div>
    <button class="icon-btn" type="button" data-action="dismiss-install" aria-label="${t('Dismiss')}">×</button>
  </aside>`;
}

const searchable = (r) => `${r.name} ${r.text ?? ''} ${personName(r.owner)}`;
const ownerOf = (r) => r.owner ?? state.me;

// ---------- finder: search, filters (person, date, status) and pages ----------

// Typing or filtering repaints only the results, so the search box keeps its focus.
function renderList() {
  const list = $('#list');
  if (!list) return;
  list.innerHTML = listHtml(parseRoute().id);
  const { who, when, status } = state.f;
  $('.filter-clear').hidden = !(who || when || status || state.q.trim());
  document.querySelectorAll('[data-filter]').forEach((x) => x.closest('.filter').classList.toggle('is-set', !!x.value));
}

const PAGE = 20;
const STATUS_GROUPS = {
  live: ['live'],
  done: ['done'],
  progress: ['recording', 'pending', 'uploading', 'processing'],
  attention: ['failed', 'interrupted', 'uploaded'],
};
const dayStart = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const WHEN = { today: 0, week: 6, month: 29 }; // days back from the start of today

function filtered() {
  const { who, when, status } = state.f;
  const q = state.q.trim();
  const since = when in WHEN ? dayStart(Date.now()) - WHEN[when] * 86400000 : 0;
  return state.recordings.filter((r) => (!who || ownerOf(r) === who)
    && (!since || r.createdAt >= since)
    && (!status || STATUS_GROUPS[status].includes(r.status))
    && has(searchable(r), q));
}

function dayLabel(ms) {
  const today = dayStart(Date.now()), d = dayStart(ms);
  if (d === today) return t('Today');
  if (d === today - 86400000) return t('Yesterday');
  return new Date(ms).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', ...(new Date(ms).getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}

function rowHtml(r, activeId, q) {
  const snip = q && !has(r.name, q) && r.text ? snippet(r.text, q) : '';
  const who = ownerOf(r);
  return `<li><a class="item${r.id === activeId ? ' is-active' : ''}${r.status === 'live' ? ' is-live' : ''}" href="#/r/${r.id}"${r.id === activeId ? ' aria-current="page"' : ''}>
    <time class="item-time" datetime="${new Date(r.createdAt).toISOString()}">${fmtTime(r.createdAt)}</time>
    <span class="item-main"><span class="item-name">${hl(r.name, q)}</span>
      <span class="item-meta"><span class="avatar avatar-xs" aria-hidden="true">${esc(initials(who))}</span><span class="item-who">${hl(personName(who), q)}</span>${who === state.me ? `<span class="you">${t('you')}</span>` : ''}<span>${fmtDur(r.durationMs)}</span>${r.speakers?.length ? `<span class="item-extra">${tn(r.speakers.length, '{n} speaker', '{n} speakers')}</span>` : ''}${r.source === 'mic+system' ? `<span class="item-extra">${t('Mic + device')}</span>` : ''}</span>
      ${snip ? `<span class="item-snip">${hl(snip, q)}</span>` : ''}</span>${chip(r)}</a></li>`;
}

function liveNowHtml() {
  const lives = state.recordings.filter((r) => r.status === 'live' && !r.local);
  return lives.length ? `<section class="live-now" aria-labelledby="h-live-now"><h2 class="group-title" id="h-live-now"><i class="live" aria-hidden="true"></i>${t('Live now')}</h2>
    <ul class="list">${lives.map((r) => `<li><a class="live-link" href="#/live/${r.id}"><span class="live-pulse" aria-hidden="true"></span>
      <span class="live-link-text"><strong>${esc(r.name)}</strong><span class="item-meta">${mine(r) ? t('You') : esc(personName(r.owner))} · ${t('since {time}', { time: fmtTime(r.createdAt) })}${r.speakers?.length ? ` · ${tn(r.speakers.length, '{n} speaker', '{n} speakers')}` : ''}</span></span>
      <span class="live-cta">${t('Live minutes')} <span aria-hidden="true">›</span></span></a></li>`).join('')}</ul></section>` : '';
}

function finderHtml() {
  const people = [...new Set(state.recordings.map(ownerOf).filter(Boolean))].sort((a, b) => (a === state.me ? -1 : b === state.me ? 1 : personName(a).localeCompare(personName(b))));
  const sel = (id, label, value, opts) => `<label class="filter${value ? ' is-set' : ''}"><span class="sr-only">${label}</span><select id="${id}" data-filter="${id.slice(2)}">${opts.map(([v, t]) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
  const { who, when, status } = state.f;
  return `<div class="finder" data-tour="search">
    <div class="field">${ic('search')}<label class="sr-only" for="q">${t('Search all recordings')}</label>
      <input id="q" type="search" placeholder="${t('Search names, transcripts and people')}" value="${esc(state.q)}" autocomplete="off" enterkeyhint="search"></div>
    <div class="filters" role="group" aria-label="${t('Filters')}">
      ${sel('f-who', t('Person'), who, [['', t('Everyone')], ...people.map((p) => [p, p === state.me ? t('You') : personName(p)])])}
      ${sel('f-when', t('Date'), when, [['', t('Any date')], ['today', t('Today')], ['week', t('Last 7 days')], ['month', t('Last 30 days')]])}
      ${sel('f-status', t('Status'), status, [['', t('Any status')], ['live', t('Live')], ['done', t('Transcribed')], ['progress', t('In progress')], ['attention', t('Needs attention')]])}
      <button class="filter-clear" type="button" data-action="clear-filters"${who || when || status || state.q ? '' : ' hidden'}>${t('Clear')}</button>
    </div></div>`;
}

function listHtml(activeId) {
  if (!state.recordings.length) {
    return `<div class="empty"><h2>${t('No recordings yet')}</h2><p>${t('Tap the red orb to record your first meeting. The whole TMF team sees it live and finds it here by date.')}</p><a class="btn btn-ghost btn-small" href="#/help">${t('How it works')}</a></div>`;
  }
  const q = state.q.trim();
  const items = filtered();
  const pages = Math.max(1, Math.ceil(items.length / PAGE));
  state.pg = Math.min(Math.max(1, state.pg), pages);
  const page = items.slice((state.pg - 1) * PAGE, state.pg * PAGE);
  const count = `<p class="results" aria-live="polite">${tn(items.length, '{n} recording', '{n} recordings')}${pages > 1 ? ` · ${t('page {pg} of {pages}', { pg: state.pg, pages })}` : ''}</p>`;
  if (!items.length) return `${count}<p class="empty-small">${q ? t('Nothing matches “{q}” with these filters.', { q: esc(q) }) : t('Nothing matches with these filters.')}</p>`;
  // Newest first, one compact panel per day.
  const days = new Map();
  for (const r of page) { const k = dayStart(r.createdAt); if (!days.has(k)) days.set(k, []); days.get(k).push(r); }
  const groups = [...days].map(([k, list]) => `<section class="day" aria-labelledby="d-${k}"><h2 class="group-title" id="d-${k}">${esc(dayLabel(k))} <span class="muted">${list.length}</span></h2>
    <ul class="rows">${list.map((r) => rowHtml(r, activeId, q)).join('')}</ul></section>`).join('');
  const pager = pages > 1 ? `<nav class="pager" aria-label="${t('Pages')}">
    <button class="btn btn-ghost btn-small" type="button" data-action="page" data-pg="${state.pg - 1}"${state.pg === 1 ? ' disabled' : ''}><span aria-hidden="true">‹</span> ${t('Newer')}</button>
    <span class="mono">${state.pg} / ${pages}</span>
    <button class="btn btn-ghost btn-small" type="button" data-action="page" data-pg="${state.pg + 1}"${state.pg === pages ? ' disabled' : ''}>${t('Older')} <span aria-hidden="true">›</span></button></nav>` : '';
  return count + groups + pager;
}

// ---------- home hero (Matrix's dashboard hero) ----------

function heroHtml() {
  const now = new Date();
  const h = now.getHours();
  const first = personName(state.me).split(' ')[0] || t('there');
  const greet = `${h < 12 ? t('Good morning') : h < 20 ? t('Good afternoon') : t('Good evening')}, ${first}`;
  const today = state.recordings.filter((r) => r.createdAt >= dayStart(Date.now()));
  const live = state.recordings.filter((r) => r.status === 'live' && !r.local);
  const weekMs = state.recordings.filter((r) => r.createdAt >= dayStart(Date.now()) - 6 * 86400000).reduce((a, r) => a + (r.durationMs || 0), 0);
  const lede = live.length ? `<strong>${tn(live.length, 'A meeting is live now.', '{n} meetings are live now.')}</strong> ${t('Follow the live minutes or start your own.')}`
    : today.length ? `<strong>${tn(today.length, '{n} meeting', '{n} meetings')}</strong> ${t('recorded today by the team.')}` : t('Nothing recorded yet today. Tap the orb when the meeting starts.');
  const fig = (label, value) => `<div class="figure"><span class="figure-label">${label}</span><strong class="figure-value">${value}</strong></div>`;
  return `<section class="hero" aria-labelledby="hero-h">
    <div id="hero-field"></div>
    <div class="hero-copy">
      <p class="hero-date mono">${esc(now.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' }))}</p>
      <h1 id="hero-h">${esc(greet).split(' ').map((w) => `<span class="word">${w} </span>`).join('')}</h1>
      <p class="hero-lede">${lede}</p>
      <div class="hero-actions">
        <button class="btn btn-primary" type="button" data-action="record"><span class="rec-dot" aria-hidden="true"></span>${t('Record a meeting')}</button>
        ${live.length ? `<a class="btn btn-ghost" href="#/live/${live[0].id}">${t('Follow live')} <span aria-hidden="true">→</span></a>` : `<button class="btn btn-ghost" type="button" data-action="focus-search">${t('Search')}</button>`}
      </div>
    </div>
    <div class="pulse" aria-label="${t('This week')}">${fig(t('Today'), today.length)}${fig(t('Live now'), live.length)}${fig(t('Recorded in 7 days'), fmtSpan(weekMs))}</div>
    <img class="hero-mark" src="icons/mark-512.png" alt="" width="200" height="200">
  </section>`;
}

// ---------- detail ----------

function notifyOffer(r) {
  if (r.status !== 'processing' || !mine(r)) return '';
  if (!canNotify()) return isIOS() && !isStandalone() ? `<p class="hint">${t('Install Notes on your Home Screen to get a notification when transcripts are ready.')}</p>` : '';
  if (Notification.permission !== 'default' || store.get('notifyAsked', false)) return '';
  return `<aside class="card card-accent"><p>${t('Want a notification when the transcript and notes are ready?')}</p>
    <div class="row"><button class="btn btn-primary btn-small" type="button" data-action="notify-on">${t('Notify me')}</button>
    <button class="btn btn-ghost btn-small" type="button" data-action="notify-no">${t('No thanks')}</button></div></aside>`;
}

const speakerClass = (s) => 'spk-' + ((String(s ?? 'A').charCodeAt(0) || 0) % 5);
// "Speaker A", or the name the person gave when they introduced themself ("yo soy Laura"; the server finds it).
const spkName = (f, s) => f.speakerNames?.[s] ?? (s ? t('Speaker {s}', { s }) : t('Speaker'));

// Where a quote was said, so a decision or task can play its moment (as Matrix does with its sources).
function quoteAt(parts, quote) {
  const q = norm(quote).replace(/\s+/g, ' ').slice(0, 60).trim();
  if (!q) return null;
  const hit = parts.find((p) => norm(p.text).replace(/\s+/g, ' ').includes(q));
  return hit ? hit.start ?? 0 : null;
}
const listen = (parts, quote, canSeek) => {
  const at = canSeek ? quoteAt(parts, quote) : null;
  return at === null ? '' : `<button class="ts" type="button" data-action="seek" data-ms="${at}" aria-label="${t('Listen from {time}', { time: fmtDur(at) })}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg>${fmtDur(at)}</button>`;
};

// On a computer the notes show the summary and fold the rest to a count and its first line (Víctor, 2026-12-05);
// phones keep them open. What someone opens or closes stays so while the live notes refresh.
const folds = {};
const wide = () => matchMedia('(min-width: 900px)').matches;
document.addEventListener('toggle', (e) => { if (e.target.dataset?.fold) folds[e.target.dataset.fold] = e.target.open; }, true);
function notesBody(n, parts, canSeek, q) {
  const block = (title, body, icon = '') => `<section class="note-block"><h3>${icon && ic(icon)}${title}</h3>${body}</section>`;
  const fold = (key, title, items, peek, body, icon = '') => {
    const open = (q && body.includes('<mark>')) || (folds[key] ?? !wide());
    return `<details class="note-block note-fold" data-fold="${key}"${open ? ' open' : ''}><summary><h3>${icon && ic(icon)}${title}<span class="fold-count">${items.length}</span></h3><span class="fold-peek">${esc(peek(items[0]))}</span></summary>${body}</details>`;
  };
  const fresh = (x) => (n.kind === 'live' && x.addedAt && x.addedAt === n.at ? ' class="is-new"' : '');
  return `${block(t('Summary'), `<p>${hl(n.summary, q) || `<span class="muted">${t('Nothing to summarise yet.')}</span>`}</p>`)}
    ${n.keyPoints.length ? fold('points', t('Key points'), n.keyPoints, (k) => k, `<ul class="points">${n.keyPoints.map((k) => `<li>${hl(k, q)}</li>`).join('')}</ul>`) : ''}
    ${n.decisions.length ? fold('decisions', t('Decisions'), n.decisions, (d) => d.text, `<ul class="points points-decision">${n.decisions.map((d) => `<li${fresh(d)}>${hl(d.text, q)} ${listen(parts, d.quote, canSeek)}</li>`).join('')}</ul>`) : ''}
    ${n.tasks.length ? fold('tasks', t('Tasks'), n.tasks, (k) => k.title, `<ul class="tasks">${n.tasks.map((k) => `<li${fresh(k)}><span class="task-box" aria-hidden="true"></span><div><p>${hl(k.title, q)}</p>
      <p class="task-meta">${k.owner ? `<span class="chip">${esc(k.owner)}</span>` : `<span class="chip chip-quiet">${t('No owner said')}</span>`}${k.due ? ` <span class="chip chip-warn">${t('Due {date}', { date: esc(new Date(k.due + 'T12:00').toLocaleDateString(locale, { dateStyle: 'medium' })) })}</span>` : ''} ${listen(parts, k.quote, canSeek)}</p></div></li>`).join('')}</ul>`, 'tasks')
      : block(t('Tasks'), `<p class="muted">${t('No tasks were found.')}</p>`, 'tasks')}
    ${n.commands?.length ? fold('commands', t('Requests to Cortex'), n.commands, (c) => c.text, `<p class="hint">${t('Notes writes them down; it does not carry them out yet.')}</p><ul class="points">${n.commands.map((c) => `<li${fresh(c)}>${hl(c.text, q)} ${listen(parts, c.quote, canSeek)}</li>`).join('')}</ul>`) : ''}`;
}

function notesHtml(f, parts, q) {
  const live = f.status === 'live';
  if (f.notes) {
    const head = f.notes.kind === 'live'
      ? `<p class="notes-meta"><span class="chip chip-live"><i class="live" aria-hidden="true"></i>${t('Live notes')}</span> ${t('updated {ago}', { ago: ago(f.notes.at) })} · ${live ? t('Cortex refreshes them every minute') : t('Cortex refreshed them every minute. The final notes come with the transcript.')}</p>`
      : `<p class="notes-meta"><span class="chip chip-ok">Cortex</span> ${esc(f.notes.model)} · ${fmtDate(f.notes.at)}</p>`;
    const busy = f.notesStatus === 'processing' ? `<p class="muted"><span class="spinner" aria-hidden="true"></span> ${t('Cortex is rewriting the notes from the full transcript…')}</p>` : '';
    const retry = f.status === 'done' && f.notesStatus !== 'processing' ? `<button class="btn btn-ghost btn-small" type="button" data-action="notes" data-id="${f.id}">${t('Rewrite the notes')}</button>` : '';
    return `${head}${busy}${notesBody(f.notes, parts, !live && !f.local, q)}${retry}`;
  }
  if (!state.notesEnabled) return `<p class="muted">${t('AI notes are not set up on the server.')}</p>`;
  if (f.notesStatus === 'failed') return `<p class="error" role="alert">${t('Cortex could not write the notes: {why}', { why: esc(tErr(f.notesError) ?? t('unknown error')) })}</p><button class="btn btn-primary btn-small" type="button" data-action="notes" data-id="${f.id}">${t('Try again')}</button>`;
  if (live) return `<p class="muted"><span class="spinner" aria-hidden="true"></span> ${t('Live notes appear after the first minute of conversation and refresh every minute.')}</p>`;
  if (f.status === 'done') return `<p class="muted"><span class="spinner" aria-hidden="true"></span> ${t('Cortex is writing the summary, key points and tasks…')}</p>`;
  return `<p class="muted">${t('The notes are written by Cortex once the recording is transcribed.')}</p>`;
}

function transcriptHtml(f, parts, q) {
  const live = f.status === 'live';
  const canSeek = !live && !f.local;
  const shown = q ? parts.filter((p) => has(p.text, q)) : parts;
  const partial = live && f.live?.partial ? `<li class="is-partial"><p class="spk">${t('Now')}</p><p>${esc(f.live.partial)}</p></li>` : '';
  if (!parts.length && !partial) {
    return f.status === 'done' ? `<p>${hl(f.transcript?.text, q) || `<span class="muted">${t('No speech was detected.')}</span>`}</p>`
      : live ? `<p class="muted">${t('Waiting for the first words…')}</p>` : '';
  }
  if (q && !shown.length) return `<p class="empty-small">${t('“{q}” is not in the transcript.', { q: esc(q) })}</p>`;
  return `${q ? `<p class="muted">${t('{n} of {total} lines mention “{q}”.', { n: shown.length, total: parts.length, q: esc(q) })}</p>` : ''}<ol class="utterances${live ? ' is-live' : ''}">${shown.map((u) => `<li data-start="${u.start ?? 0}">
    <p class="spk ${speakerClass(u.speaker)}">${u.speaker && !f.local ? renameBtn(f, u.speaker) : esc(spkName(f, u.speaker))} ${canSeek ? `<button class="ts" type="button" data-action="seek" data-ms="${u.start ?? 0}" aria-label="${t('Play from {time}', { time: fmtDur(u.start) })}">${fmtDur(u.start)}</button>` : `<time>${fmtDur(u.start)}</time>`}</p>
    <p>${hl(u.text, q)}</p></li>`).join('')}${q ? '' : partial}</ol>`;
}

function detailsHtml(f) {
  const tr = f.transcript;
  const sp = f.speakers?.length ? f.speakers : [...new Set(partsOf(f).map((p) => p.speaker).filter(Boolean))];
  const words = (tr?.text ?? '').split(/\s+/).filter(Boolean).length;
  const row = (k, v) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : '');
  return `<dl class="facts">
    ${row(t('Recorded by'), `${mine(f) ? t('You') : esc(personName(f.owner))} <span class="muted">${esc(f.owner ?? '')}</span>`)}
    ${row(t('Recorded'), fmtDate(f.createdAt))}
    ${row(t('Duration'), fmtDur(f.durationMs || tr?.durationMs))}
    ${row(t('Size'), f.bytes ? mb(f.bytes) : f.local ? t('On this device until it uploads') : '—')}
    ${row(t('Format'), esc(fmtMime(f.mimeType)))}
    ${row(t('Source'), f.source === 'mic+system' ? t('Microphone + device sound') : t('Microphone'))}
    ${row(t('Speakers'), sp.length ? `${sp.length} <span class="muted">(${sp.map((s) => `<button class="spk-name ${speakerClass(s)}" type="button" data-action="rename-speaker" data-id="${esc(f.id)}" data-spk="${esc(s)}" title="${t('Change the name')}">${esc(f.speakerNames?.[s] ? `${s} · ${f.speakerNames[s]}` : s)}</button>`).join(', ')})</span>` : '—')}
    ${row(t('Language'), tr?.language ? esc(langName(tr.language)) : '—')}
    ${row(t('Words'), words ? words.toLocaleString(locale) : '—')}
    ${row(t('Transcription'), tr?.model ? esc(MODEL_NAMES[tr.model] ?? tr.model) : '—')}
    ${row(t('Notes|tab'), f.notes ? `Cortex · ${esc(f.notes.model)}` : '—')}
    ${row(t('Spend'), usageHtml(f))}
    ${row(t('Uploaded'), f.uploadedAt ? fmtDate(f.uploadedAt) : '—')}
    ${row(t('Transcribed'), f.transcribedAt ? fmtDate(f.transcribedAt) : '—')}
    ${row(t('ID'), `<span class="mono">${esc(f.id)}</span>`)}
  </dl>`;
}

const TABS = [['notes', t('Notes|tab')], ['transcript', t('Transcript')], ['details', t('Details')]];

function panelsHtml(f) {
  const q = state.dq.trim();
  const parts = partsOf(f);
  const count = (tab) => {
    if (!q) return '';
    const n = tab === 'transcript' ? parts.filter((p) => has(p.text, q)).length
      : tab === 'notes' && f.notes ? [f.notes.summary, ...f.notes.keyPoints, ...f.notes.decisions.map((d) => d.text), ...f.notes.tasks.map((t) => t.title)].filter((s) => has(s, q)).length : 0;
    return tab === 'details' ? '' : ` <span class="count">${n}</span>`;
  };
  const body = state.tab === 'transcript' ? transcriptHtml(f, parts, q) : state.tab === 'details' ? detailsHtml(f) : notesHtml(f, parts, q);
  return `<div class="tabs-row" role="tablist" aria-label="${t('Recording sections')}">${TABS.map(([k, label]) => `<button type="button" role="tab" id="tab-${k}" aria-selected="${state.tab === k}" aria-controls="panel" data-action="tab" data-tab-key="${k}">${label}${count(k)}</button>`).join('')}</div>
    <div class="panel" id="panel" role="tabpanel" aria-labelledby="tab-${state.tab}">${body}</div>`;
}

function detailHtml(r) {
  const f = { ...r, ...(state.full[r.id] ?? {}), local: r.local };
  const own = mine(f);
  const live = f.status === 'live';
  const transcribe = f.local ? (f.status === 'pending' ? `<button class="btn btn-primary" type="button" data-action="upload" data-id="${f.id}">${t('Upload now')}</button>` : '')
    : ['failed', 'uploaded', 'interrupted'].includes(f.status) && f.bytes ? `<button class="btn btn-primary" type="button" data-action="transcribe" data-id="${f.id}">${f.status === 'failed' ? t('Try again') : t('Transcribe')}</button>` : '';
  const title = own && !f.local && !live
    ? `<label class="sr-only" for="name">${t('Recording name')}</label><input class="title-input" id="name" data-id="${f.id}" value="${esc(f.name)}" maxlength="120" autocomplete="off">`
    : `<h1 class="title-static">${esc(f.name)}</h1>`;
  const sections = ['done', 'live', 'processing'].includes(f.status) || f.notes || f.local;
  return `<article class="detail">
    ${title}
    <p class="meta">${own ? t('You') : esc(personName(f.owner))} · ${fmtDate(f.createdAt)} · ${fmtDur(f.durationMs)}${f.source === 'mic+system' ? ` · ${t('Mic + device sound')}` : ''} ${chip(f)}${f.recovered ? ` <span class="chip">${t('Recovered')}</span>` : ''}</p>
    ${live ? `<p class="live-banner"><span class="live" aria-hidden="true"></span>${own ? t('You are recording this meeting.') : t('{person} is recording this meeting.', { person: esc(personName(f.owner)) })} ${t('The transcript and notes update by themselves.')} <a class="btn btn-primary btn-small" href="#/live/${f.id}">${t('Open live minutes')}</a></p><div class="acta-live">${liveBarHtml(f)}</div>` : ''}
    ${f.status === 'interrupted' ? `<p class="hint">${t('The live session stopped without saving the audio yet. It finishes when the recording device uploads it.')}</p>` : ''}
    ${['recording', 'live', 'interrupted'].includes(f.status) && !f.bytes ? '' : '<div id="player-slot"></div>'}
    <div class="actions">
      ${transcribe}
      ${f.status === 'done' ? `<button class="btn btn-primary${ready.has('share:' + f.id) ? ' is-busy' : ''}" type="button" data-action="share" data-id="${f.id}" title="${t('Share audio, transcript and notes')}">${ic('share')}<span class="lbl">${ready.has('share:' + f.id) ? READY : t('Share audio, transcript and notes')}</span></button>` : ''}
      ${live || f.status === 'recording' ? '' : `<button class="btn btn-ghost${ready.has('save-audio:' + f.id) ? ' is-busy' : ''}" type="button" data-action="save-audio" data-id="${f.id}" title="${t('Save audio')}">${ic('save')}<span class="lbl">${ready.has('save-audio:' + f.id) ? READY : t('Save audio')}</span></button>`}
      ${own && !live ? `<button class="btn btn-ghost btn-danger" type="button" data-action="delete" data-id="${f.id}"${['recording', 'uploading'].includes(f.status) ? ' disabled' : ''} title="${t('Delete')}">${ic('delete')}<span class="lbl">${t('Delete')}</span></button>` : ''}
    </div>
    ${f.local && f.status === 'pending' ? `<p class="hint">${t('Saved on this device. It goes to the TMF server as soon as there is a connection.')}</p>` : ''}
    ${f.error && ['failed', 'pending'].includes(f.status) ? `<p class="error" role="alert">${esc(tErr(f.error))}</p>` : ''}
    ${progressPct(f) === null ? '' : `<div class="progress-box"><p class="progress"><span class="spinner" aria-hidden="true"></span><span>${f.status === 'uploading' ? t('Uploading to the TMF server.') : t('ElevenLabs Scribe v3 is transcribing with speakers, then Cortex writes the notes. You can close Notes meanwhile; you get a notice when it is ready.')}</span><strong class="pct" data-pct="${f.id}">${progressPct(f)}%</strong></p>
      <progress max="100" value="${progressPct(f)}" data-pct="${f.id}" aria-label="${f.status === 'uploading' ? t('Upload') : t('Transcription, estimated')}"></progress></div>`}
    ${notifyOffer(f)}
    ${sections ? `<div class="dsearch"><label class="sr-only" for="dq">${t('Search in this recording')}</label><input id="dq" type="search" placeholder="${t('Search in this recording')}" value="${esc(state.dq)}" autocomplete="off" enterkeyhint="search"></div>
      <div id="d-panels">${panelsHtml(f)}</div>` : ''}
  </article>`;
}

function viewRecordings(id) {
  const r = id && state.recordings.find((x) => x.id === id);
  const detail = r ? detailHtml(r)
    : id ? `<div class="placeholder"><p>${t('This recording no longer exists.')}</p><a class="btn btn-ghost btn-small" href="#/">${t('Back to recordings')}</a></div>`
    : `<div class="placeholder"><img src="icons/mark-128.png" alt="" width="56" height="56"><p>${t('Select a recording to see its notes and transcript.')}</p></div>`;
  return `${id ? '' : heroHtml()}<div class="split" data-mode="${id ? 'detail' : 'list'}">
    <section class="pane-list" aria-labelledby="h-list">
      <header class="page-head"><h1 id="h-list">${t('Recordings')}</h1>${navigator.onLine ? '' : `<span class="chip chip-warn">${t('Offline')}</span>`}</header>
      ${installCard()}
      ${liveNowHtml()}
      ${finderHtml()}
      <div id="list">${listHtml(id)}</div>
    </section>
    <section class="pane-detail" aria-label="${t('Recording details')}">${detail}</section>
  </div>`;
}

// ---------- agents, settings, help ----------

const apiBase = () => new URL('api', location.href.split('#')[0]).href;

function viewAgents() {
  const base = apiBase();
  const tokens = state.tokens === null ? `<p class="muted"><span class="spinner" aria-hidden="true"></span> ${t('Loading your tokens…')}</p>`
    : state.tokens.length ? `<ul class="token-list">${state.tokens.map((k) => `<li><div><strong>${esc(k.name)}</strong><span class="mono">${t('Created {date}', { date: fmtDate(k.createdAt) })} · ${k.usedAt ? t('last used {ago}', { ago: ago(k.usedAt) }) : t('never used')}</span></div>
        <button class="btn btn-ghost btn-small btn-danger" type="button" data-action="revoke-token" data-id="${k.id}" data-name="${esc(k.name)}">${t('Revoke')}</button></li>`).join('')}</ul>`
    : `<p class="muted">${t('You have no tokens yet.')}</p>`;
  const code = (s) => `<pre class="code"><code>${esc(s)}</code></pre>`;
  return `<div class="page">
    <header class="page-head"><h1>${t('Agents and API')}</h1></header>
    <p class="lead">${t('An agent can follow any TMF meeting live: the transcript as it is spoken, and the summary, key points and tasks Cortex refreshes every minute. Tokens are personal and read-only.')}</p>
    <section class="card" aria-labelledby="h-tk"><h2 id="h-tk">${t('Your tokens')}</h2>${tokens}
      <div class="row row-input"><label class="sr-only" for="token-name">${t('Token name')}</label><input id="token-name" type="text" placeholder="${t('Name, e.g. Claude in CAS')}" maxlength="60" autocomplete="off">
      <button class="btn btn-primary" type="button" data-action="create-token">${t('Create token')}</button></div></section>
    <section class="card" aria-labelledby="h-ep"><h2 id="h-ep">${t('What an agent can read')}</h2>
      <table class="endpoints"><tbody>
        <tr><td class="mono">GET /api/live</td><td>${t('Meetings being recorded right now.')}</td></tr>
        <tr><td class="mono">GET /api/recordings/&lt;id&gt;/events</td><td>${t('Live stream (Server-Sent Events) of one meeting: every new line, speaker and notes update.')}</td></tr>
        <tr><td class="mono">GET /api/live/events</td><td>${t('Live stream of every meeting change in Notes.')}</td></tr>
        <tr><td class="mono">GET /api/recordings</td><td>${t('All recordings, with their text for search.')}</td></tr>
        <tr><td class="mono">GET /api/recordings/&lt;id&gt;</td><td>${t('One recording: transcript with speakers and times, notes, details.')}</td></tr>
        <tr><td class="mono">GET /api/recordings/&lt;id&gt;/audio</td><td>${t('The audio file.')}</td></tr>
      </tbody></table></section>
    <section class="card" aria-labelledby="h-ex"><h2 id="h-ex">${t('Examples')}</h2>
      <p class="hint">${t('Keep the token in an environment variable, never in a file or a chat.')}</p>
      ${code(`curl -H "Authorization: Bearer $NOTES_TOKEN" ${base}/live`)}
      ${code(`curl -N -H "Authorization: Bearer $NOTES_TOKEN" ${base}/recordings/<id>/events`)}
      <p class="hint">${t('Each <span class="mono">recording</span> event carries the whole meeting: <span class="mono">live.segments[].parts[]</span> with speaker, text and start (ms), <span class="mono">live.partial</span> for the line being spoken, and <span class="mono">notes</span> (summary, keyPoints, decisions, tasks).')}</p></section>
  </div>`;
}

function prefsHtml() {
  const row = (k, label, hint) => `<label class="pref"><input type="checkbox" data-pref="${k}"${state.prefs[k] ? ' checked' : ''}><span><strong>${label}</strong><span class="hint">${hint}</span></span></label>`;
  return `<fieldset class="prefs"><legend>${t('Tell me when')}</legend>
    ${row('live', t('A teammate starts recording'), t('So you can follow the live minutes.'))}
    ${row('transcript', t('My transcript is ready, or it failed'), t('When ElevenLabs finishes a recording you made.'))}
    ${row('release', t('There is a new version of Notes'), t('What changed, in What’s new.'))}</fieldset>
    <p class="hint">${t('Saved in your TMF profile: it applies to the bell, pop-ups and system notifications on all your devices.')}</p>`;
}

function notifySettings() {
  if (!canNotify()) {
    return isIOS() && !isStandalone()
      ? `<p>${t('On iPhone and iPad, system notifications work once Notes is on your Home Screen (iOS 16.4 or later). The bell in Notes always works.')}</p>`
      : `<p>${t('This browser does not support system notifications. The bell in Notes always works.')}</p>`;
  }
  if (Notification.permission === 'denied') return `<p>${t('Notifications are blocked for this site. Allow them in your browser or system settings.')}</p>`;
  if (Notification.permission === 'granted' && store.get('notify', false)) {
    return `<p>${t('On. You get a system notification when your transcript is ready, a teammate goes live or a recording stops by itself.')}</p>
      ${isStandalone() || isIOS() ? '' : `<p class="hint">${t('On a computer the browser appears as the sender. Install Notes (below) and its notifications show the Notes icon.')}</p>`}
      <div class="row"><button class="btn btn-ghost btn-small" type="button" data-action="notify-test">${t('Send a test')}</button>
      <button class="btn btn-ghost btn-small" type="button" data-action="notify-off">${t('Turn off')}</button></div>`;
  }
  return `<p>${t('Get a system notification when your transcript is ready or a teammate goes live.')}</p><button class="btn btn-primary btn-small" type="button" data-action="notify-on">${t('Turn on')}</button>`;
}

function installSettings() {
  if (isStandalone()) return `<p>${t('Notes is installed on this device.')}</p>`;
  if (state.installPrompt) return `<p>${t('Open Notes from your Home Screen, full screen and offline.')}</p><button class="btn btn-primary btn-small" type="button" data-action="install">${t('Install Notes')}</button>`;
  if (isIOS()) return `<ol class="steps"><li>${t('Open Notes in <strong>Safari</strong>.')}</li><li>${t('Tap <strong>Share</strong> (or <strong>•••</strong> and then <strong>Share</strong>).')}</li><li>${t('Tap <strong>View more</strong> and then <strong>Add to Home Screen</strong>.')}</li><li>${t('Turn on <strong>Open as Web App</strong> and tap <strong>Add</strong>. Notes then opens full screen, without the Safari bars.')}</li></ol>`;
  return `<p>${t('Use your browser menu and choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.')}</p>`;
}

function viewSettings() {
  return `<div class="page">
    <header class="page-head"><h1>${t('Settings')}</h1></header>
    <section class="card" aria-labelledby="h-ac"><h2 id="h-ac">${t('Account')}</h2>
      <p>${state.me ? t('Signed in to TMF as <strong>{email}</strong>.', { email: esc(state.me) }) : t('Checking your TMF session…')}</p>
      <a class="btn btn-ghost btn-small" href="api/logout">${t('Sign out')}</a></section>
    <section class="card" aria-labelledby="h-lg"><h2 id="h-lg">${t('Language')}</h2>
      <label class="filter lang-pick"><span class="sr-only">${t('Language')}</span><select id="lang">${[['es', 'Español'], ['en', 'English']].map(([v, l]) => `<option value="${v}"${v === lang ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <p class="hint">${t('Notes is in Spanish, with English as an option. Saved on this device.')}</p></section>
    <section class="card" aria-labelledby="h-tx"><h2 id="h-tx">${t('Transcription and notes')}</h2>
      <p>${t('Every recording is transcribed with <strong>ElevenLabs Scribe v3</strong>, with speakers, as soon as it uploads. While you record, <strong>Scribe v3 Realtime</strong> writes the live transcript.')}</p>
      <p>${state.notesEnabled ? t('The summary, key points, decisions and tasks are written by <strong>Cortex</strong>, the same engine as Matrix.') : t('AI notes are not set up on the server.')}</p>
      <p class="hint">${t('Notes uses the TMF team accounts. There is no key to add.')}</p></section>
    <section class="card" aria-labelledby="h-nt"><h2 id="h-nt">${t('Notifications')}</h2>${prefsHtml()}
      <h3 class="sub-h">${t('System notifications on this device')}</h3>${notifySettings()}</section>
    <section class="card" aria-labelledby="h-in"><h2 id="h-in">${t('Install')}</h2>${installSettings()}</section>
    <section class="card" aria-labelledby="h-st"><h2 id="h-st">${t('Storage')}</h2>
      <p id="storage">${t('Checking space…')}</p>
      <p class="hint">${t('Recordings, transcripts and notes are stored on the TMF server and everyone at TMF can see them. A recording stays on this device only until it uploads.')}</p></section>
    <section class="card" aria-labelledby="h-ab"><h2 id="h-ab">${t('About')}</h2>
      <p>${t('Notes {v}, made for The Mind Factory. Powered by <a href="https://github.com/arturogj92/memois" target="_blank" rel="noopener">Memois</a>, the open source meeting recorder.', { v: VERSION })}</p>
      <div class="row"><button class="btn btn-ghost btn-small" type="button" data-action="news">${t("What's new")}</button><button class="btn btn-ghost btn-small" type="button" data-action="tour">${t('Take the tour')}</button></div></section>
  </div>`;
}

const GUIDES = [
  [t('Record a meeting'), `<ol class="steps"><li>${t('Tap the <strong>red orb</strong>. The first time, allow the microphone.')}</li>
    <li>${t('On a computer, choose <strong>Microphone + device sound</strong> for calls in Meet, Teams or Zoom. Pick the tab or screen with the call and turn on <strong>Share audio</strong> (on a Mac, share the tab: whole-screen sound needs macOS 14.2 or later). Both sounds are recorded and transcribed.')}</li>
    <li>${t('On a phone, browsers can only use the microphone. Put the call on speaker or place the phone near the people talking.')}</li>
    <li>${t('While you record, the transcript appears live and Cortex writes notes every minute. Keep Notes open; the screen stays on.')}</li>
    <li>${t("When a teammate is recording, open <strong>Live now</strong> at the top of Recordings to follow the live minutes: transcript, speakers and Cortex's notes as the meeting happens.")}</li>
    <li>${t('Tap <strong>Stop and save</strong>. Audio is saved every second, so a crash only loses the last moment.')}</li></ol>`],
  [t('Transcript, notes and tasks'), `<p>${t('After you stop, the recording uploads and ElevenLabs Scribe v3 transcribes it with speakers. Then Cortex writes a <strong>summary</strong>, the <strong>key points</strong>, the <strong>decisions</strong> and the <strong>tasks</strong> it found, with who and when when someone said so.')}</p>
    <p>${t('Tap the time next to a decision or task to hear the moment it was said. Tap any time in the transcript to play from there.')}</p>`],
  [t('Follow a meeting live'), `<p>${t('When a teammate starts recording, the bell tells you and the recording shows <strong>Live</strong>. Open it to read the transcript as it is spoken and the notes as they refresh.')}</p>`],
  [t('Search'), `<p>${t('The search at the top looks in every recording: names, transcripts and people, with filters by person, date and status. Inside a recording, the search highlights matches in the notes and filters the transcript.')}</p>`],
  [t('Agents'), `<p>${t('Create a read-only token in <a href="#/agents">Agents</a> and give it to an agent. It can list live meetings and follow their transcript and notes as a stream.')}</p>`],
  [t('Share'), `<p>${t('<strong>Share audio, transcript and notes</strong> sends the audio file and a text file with the notes and the transcript. Where files cannot be shared, it downloads both and copies the text.')}</p>`],
  [t('Install on your phone'), `<p>${t('<strong>iPhone and iPad:</strong> open Notes in Safari, tap <strong>Share</strong>, <strong>View more</strong> and <strong>Add to Home Screen</strong>, with <strong>Open as Web App</strong> on.')}</p>
    <p>${t('<strong>Android:</strong> tap <strong>Install</strong> in Notes, or open the Chrome menu and choose <strong>Install app</strong>.')}</p>
    <p>${t('<strong>Computer:</strong> in Chrome or Edge, use the install icon in the address bar.')}</p>`],
  [t('Your data and privacy'), `<p>${t('Recordings, transcripts and notes are stored on the TMF internal server, behind the TMF login, and every TMF member can see them. Audio goes to ElevenLabs to be transcribed, and the transcript to Cortex, the TMF assistant, to write the notes.')}</p>`],
  [t('Working offline'), `<p>${t('Without a connection you can still record: the recording waits on this device and uploads by itself when you are back online. The live transcript, the team list and the notes need a connection.')}</p>`],
];

function viewHelp() {
  return `<div class="page">
    <header class="page-head"><h1>${t('Help')}</h1></header>
    <div class="row"><button class="btn btn-primary btn-small" type="button" data-action="tour">${t('Take the tour')}</button><button class="btn btn-ghost btn-small" type="button" data-action="news">${t("What's new")}</button></div>
    <div class="guides">${GUIDES.map(([title, body]) => `<details class="card"><summary>${title}</summary><div class="guide-body">${body}</div></details>`).join('')}</div>
    <p class="version">${t('Notes {v} · powered by', { v: VERSION })} <a href="https://github.com/arturogj92/memois" target="_blank" rel="noopener">Memois</a></p>
  </div>`;
}

// ---------- live minutes: the meeting as it happens, transcript and minutes side by side ----------

// ---------- live: the recorder sees exactly what the people following it see (Víctor, 2026-12-04) ----------

const eventText = (e) => {
  const person = esc(personName(e.who));
  return e.kind === 'join' ? t('{person} joined the meeting', { person }) : e.kind === 'leave' ? t('{person} left the meeting', { person })
    : e.kind === 'pause' ? t('{person} paused the recording', { person }) : t('{person} resumed the recording', { person });
};
// Anyone can put the right name on a speaker; the server keeps it for the final transcript too.
const renameBtn = (f, s) => `<button class="spk-name" type="button" data-action="rename-speaker" data-id="${esc(f.id)}" data-spk="${esc(s)}" title="${t('Change the name')}">${esc(spkName(f, s))}</button>`;

function speakersHtml(f, parts) {
  const words = new Map();
  for (const p of parts) if (p.speaker) words.set(p.speaker, (words.get(p.speaker) ?? 0) + p.text.split(/\s+/).filter(Boolean).length);
  const total = [...words.values()].reduce((a, b) => a + b, 0) || 1;
  return [...words].sort((a, b) => b[1] - a[1]).map(([s, n]) => {
    const pct = Math.round((n / total) * 100);
    return `<li class="${speakerClass(s)}"><span class="acta-avatar" aria-hidden="true">${esc((f.speakerNames?.[s] ?? s).slice(0, 1).toUpperCase())}</span><span class="acta-who">${renameBtn(f, s)}</span><progress class="acta-bar" max="100" value="${pct}" aria-hidden="true"></progress><span class="mono">${pct}%</span></li>`;
  }).join('');
}

// Lines as they are said, with who joined, left, paused or resumed in between.
function streamHtml(f, parts, seen) {
  const live = f.status === 'live';
  const events = [...(f.live?.events ?? [])].sort((a, b) => a.at - b.at);
  let k = 0;
  const due = (ms) => { let out = ''; while (k < events.length && events[k].at - f.createdAt <= ms) out += `<li class="acta-event">${eventText(events[k++])}</li>`; return out; };
  const lines = parts.map((u, i) => `${due(u.start ?? 0)}<li${i >= seen ? ' class="is-new"' : ''}><p class="spk ${speakerClass(u.speaker)}">${u.speaker ? renameBtn(f, u.speaker) : esc(spkName(f, u.speaker))} <time>${fmtDur(u.start)}</time></p><p>${esc(u.text)}</p></li>`).join('');
  const rest = due(Infinity);
  const partial = live && f.live?.partial ? `<li class="is-partial"><p class="spk">${t('Now')} <span class="typing" aria-hidden="true"><i></i><i></i><i></i></span></p><p>${esc(f.live.partial)}</p></li>` : '';
  return lines || rest || partial ? `<ol class="utterances acta-lines">${lines}${rest}${partial}</ol>`
    : live ? `<p class="muted acta-wait"><span class="typing" aria-hidden="true"><i></i><i></i><i></i></span> ${t('Waiting for the first words…')}</p>` : `<p class="muted">${t('Nothing was said yet.')}</p>`;
}

function minutesHtml(f, parts) {
  const live = f.status === 'live';
  const n = f.notes;
  const busy = f.notesBusy ? `<p class="notes-busy" role="status"><span class="spinner" aria-hidden="true"></span> ${t('Cortex is updating the minutes…')}</p>` : '';
  return busy + (n
    ? `<p class="notes-meta">${n.kind === 'live' ? `<span class="chip chip-live"><i class="live" aria-hidden="true"></i>${t('Live')}</span> ${t('updated {time} · refreshed every minute', { time: fmtTime(n.at) })}` : `<span class="chip chip-ok">${t('Final')}</span> ${esc(n.model)} · ${fmtTime(n.at)}`}</p>${notesBody(n, parts, false, '')}`
    : !state.notesEnabled ? `<p class="muted">${t('AI notes are not set up on the server.')}</p>`
    : f.notesStatus === 'failed' ? `<p class="error" role="alert">${t('Cortex could not write the minutes: {why}', { why: esc(tErr(f.notesError) ?? t('unknown error')) })}</p>`
    : `<p class="muted">${live ? t('Cortex writes the first minutes after about a minute of conversation: summary, key points, decisions and tasks.') : t('Cortex is writing the minutes…')}</p>${skeleton}`);
}

// Paused, who is watching (or that only the recorder sees it), and a warning when the recorder stops sending.
function liveBarHtml(f) {
  if (f.status !== 'live') return '';
  const v = f.viewers ?? [];
  return `${f.paused ? `<span class="chip chip-warn">${t('Paused')}</span>` : ''}${f.share === false ? `<span class="chip chip-quiet">${t('Only you can see it')}</span>`
    : `<span class="chip" title="${esc(v.map(personName).join(', '))}">${v.length ? tn(v.length, '{n} watching', '{n} watching') : t('Nobody else is watching')}</span>`}<span class="chip chip-warn" data-signal="${Number(f.liveAt) || 0}" hidden></span>`;
}

// What the meeting costs: ElevenLabs bills by audio minutes; Cortex runs on the shared Codex quota (tokens).
function usageHtml(f) {
  const u = f.usage ?? {};
  const calls = (u.live?.calls ?? 0) + (u.final?.calls ?? 0);
  const tokens = ['live', 'final'].reduce((a, k) => a + (u[k]?.input ?? 0) + (u[k]?.output ?? 0), 0);
  const liveMs = f.status === 'live' || f.live?.segments?.length ? f.durationMs || 0 : 0;
  const finalMs = f.transcript ? f.transcript.durationMs || f.durationMs || 0 : 0;
  if (!calls && !liveMs && !finalMs) return '';
  const min = (ms) => (ms / 60000).toLocaleString(locale, { maximumFractionDigits: 1 });
  const p = state.prices ?? {};
  const usd = ((p.live ?? 0) * liveMs + (p.final ?? 0) * finalMs) / 3.6e6;
  return `<p class="usage"><strong>${f.status === 'live' ? t('Spend so far') : t('Spend')}</strong> ElevenLabs ${t('{min} min live', { min: min(liveMs) })}${finalMs ? ` + ${t('{min} min final', { min: min(finalMs) })}` : ''}${usd ? ` ≈ ${usd.toLocaleString(locale, { style: 'currency', currency: 'USD' })}` : ''} · Cortex ${tn(calls, '{n} call', '{n} calls')}${tokens ? `, ${t('{k} k tokens', { k: (Math.round(tokens / 100) / 10).toLocaleString(locale) })}` : ''} <span class="muted">${t('(from the shared Codex quota)')}</span></p>`;
}

function viewActa(id) {
  const r = state.recordings.find((x) => x.id === id);
  if (!r) return `<div class="placeholder"><p>${t('This meeting no longer exists.')}</p><a class="btn btn-ghost btn-small" href="#/">${t('Back to recordings')}</a></div>`;
  const pane = state.actaPane;
  const tab = (k, label) => `<button type="button" role="tab" id="acta-tab-${k}" aria-selected="${pane === k}" aria-controls="acta-${k}-pane" data-action="acta-pane" data-pane="${k}">${label}</button>`;
  return `<article class="acta" id="acta" data-id="${esc(id)}">
    <header class="acta-head">
      <div class="acta-kicker"><span id="acta-state"></span><span class="acta-clock mono" id="acta-clock" data-from="${Number(r.createdAt) || Date.now()}"></span></div>
      <h1 class="acta-title" id="acta-title"></h1>
      <p class="meta" id="acta-meta"></p>
      <div class="acta-live" id="acta-bar"></div>
      <ul class="acta-speakers" id="acta-speakers" aria-label="${t('Who is talking')}"></ul>
    </header>
    <div id="acta-ended"></div>
    <div class="tabs-row acta-switch" role="tablist" aria-label="${t('Live minutes sections')}">${tab('transcript', t('Live transcript'))}${tab('minutes', `${t('Minutes')} <i class="acta-new" id="acta-new" hidden aria-label="${t('updated')}"></i>`)}</div>
    <div class="acta-grid" data-pane="${pane}">
      <section class="card acta-pane acta-stream-pane" id="acta-transcript-pane" role="tabpanel" aria-labelledby="acta-tab-transcript">
        <h2 class="acta-h">${ic('transcript')}${t('Live transcript')} <span class="mono muted" id="acta-lines"></span></h2>
        <div class="acta-stream" id="acta-stream" role="log" tabindex="0" aria-label="${t('Live transcript')}"></div>
        <button class="btn btn-small acta-latest" id="acta-latest" type="button" data-action="acta-latest" hidden>${t('New words')} <span aria-hidden="true">↓</span></button>
      </section>
      <section class="card acta-pane acta-minutes" id="acta-minutes-pane" role="tabpanel" aria-labelledby="acta-tab-minutes">
        <h2 class="acta-h">${ic('minutes')}${t('Minutes')} <span class="mono muted">Cortex</span></h2>
        <div id="acta-minutes" aria-live="polite"></div>
      </section>
    </div>
  </article>`;
}

const skeleton = '<div class="skel" aria-hidden="true"><i></i><i></i><i></i><i class="short"></i></div>';

// Only touches what changed, so reading, scrolling and selecting are never interrupted.
function setHtml(el, html) { if (el && el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; } }

function paintActa() {
  const box = $('#acta');
  if (!box) return;
  const id = box.dataset.id;
  const r = state.recordings.find((x) => x.id === id);
  if (!r) return refresh.full();
  const f = { ...r, ...(state.full[id] ?? {}) };
  const live = f.status === 'live';
  const parts = partsOf(f);
  $('#acta-title').textContent = f.name;
  setHtml($('#acta-state'), live ? `<span class="chip chip-live"><i class="live" aria-hidden="true"></i>${t('Live minutes')}</span>` : `<span class="chip">${t('Meeting ended')}</span>`);
  const clock = $('#acta-clock');
  clock.dataset.live = live ? '1' : '';
  clock.textContent = fmtDur(live ? Date.now() - Number(clock.dataset.from) : f.durationMs);
  setHtml($('#acta-meta'), `${mine(f) ? t('You') : esc(personName(f.owner))} · ${t('started {time}', { time: fmtTime(f.createdAt) })}${f.source === 'mic+system' ? ` · ${t('Mic + device sound')}` : ''} · <a href="#/r/${f.id}">${t('Open the recording')}</a>`);
  setHtml($('#acta-bar'), liveBarHtml(f) + usageHtml(f));
  setHtml($('#acta-speakers'), speakersHtml(f, parts));
  setHtml($('#acta-ended'), live ? '' : `<p class="acta-ended"><span>${f.status === 'done' ? t('The meeting ended. The final transcript and notes are ready.') : f.status === 'interrupted' ? t('The live session stopped. The minutes finish when the recording device uploads the audio.') : t('The meeting ended. ElevenLabs and Cortex are writing the final transcript and notes.')}</span><a class="btn btn-primary btn-small" href="#/r/${f.id}">${t('Open the recording')}</a></p>`);

  // Transcript: sticks to the newest words unless the reader scrolled up.
  const stream = $('#acta-stream');
  const first = stream.dataset.h === undefined;
  const near = first || stream.scrollHeight - stream.scrollTop - stream.clientHeight < 80;
  const seen = paintActa.seen?.id === id ? paintActa.seen.n : parts.length;
  setHtml(stream, streamHtml(f, parts, seen));
  paintActa.seen = { id, n: parts.length };
  $('#acta-lines').textContent = parts.length ? tn(parts.length, '{n} line', '{n} lines') : '';
  if (near) stream.scrollTop = stream.scrollHeight;
  $('#acta-latest').hidden = near || !live;

  // Minutes: Cortex's live notes while it happens, the final ones afterwards.
  const n = f.notes;
  setHtml($('#acta-minutes'), minutesHtml(f, parts));
  // On a phone only one pane shows: a dot on Minutes says they changed.
  const at = n?.at ?? 0;
  if (state.actaPane === 'minutes' || matchMedia('(min-width: 900px)').matches) state.actaSeen[id] = at;
  $('#acta-new').hidden = !(at > (state.actaSeen[id] ?? 0));
}

setInterval(() => {
  const c = $('#acta-clock');
  if (c?.dataset.live) c.textContent = fmtDur(Date.now() - Number(c.dataset.from));
  document.querySelectorAll('[data-signal]').forEach((el) => {
    const s = Math.round((Date.now() - Number(el.dataset.signal)) / 1000);
    el.hidden = !Number(el.dataset.signal) || s < 25;
    if (!el.hidden) el.textContent = t('No signal for {s} s', { s });
  });
}, 1000);

// ---------- rendering ----------

// One persistent hero canvas, moved into each redraw: a new WebGL context per refresh would exhaust the GPU.
let hero = null;
function attachHero() {
  const slot = $('#hero-field');
  if (!slot) return;
  if (!hero) {
    const c = document.createElement('canvas');
    c.className = 'hero-field';
    c.setAttribute('aria-hidden', 'true');
    hero = c;
    slot.replaceWith(c);
    living(c, { scale: 0.6 });
  } else slot.replaceWith(hero);
}

function attachPlayer(id) {
  const slot = $('#player-slot');
  if (!slot) return;
  if (player.id !== id) {
    player.p?.stop();
    if (player.url) URL.revokeObjectURL(player.url);
    const r = state.recordings.find((x) => x.id === id);
    const p = createPlayer(r?.durationMs ?? 0, followTranscript);
    player = { id, p, url: null };
    audioBlob(id).then((blob) => {
      if (player.id !== id || !blob) return;
      player.url = URL.createObjectURL(blob);
      p.setSrc(player.url);
    }).catch(() => {});
  }
  slot.replaceWith(player.p.el); // re-inserted in the same task, so playback is not interrupted
}

// Marks the transcript line being played.
function followTranscript(ms) {
  const lines = document.querySelectorAll('.utterances li[data-start]');
  let now = null;
  for (const li of lines) { if (Number(li.dataset.start) <= ms) now = li; else break; }
  lines.forEach((li) => li.classList.toggle('is-now', li === now));
}

// A Blob (not a URL) so Safari can play it without range requests and it can be shared as a file.
async function audioBlob(id) {
  const local = await db.audio(id);
  if (local) return local;
  if (!audioCache.has(id)) {
    const p = api.audio(id);
    audioCache.set(id, p);
    p.catch(() => audioCache.delete(id));
  }
  return audioCache.get(id);
}

// Opening a server recording: load it whole, then keep it live with Server-Sent Events.
function follow(id) {
  if (watch?.id === id) return;
  watch?.es.close();
  watch = null;
  const r = id && state.recordings.find((x) => x.id === id);
  if (!r || r.local) return;
  const es = new EventSource(`api/recordings/${id}/events`);
  es.addEventListener('recording', (e) => merge(JSON.parse(e.data)));
  es.addEventListener('deleted', () => { state.server = state.server.filter((x) => x.id !== id); load({ remote: false }).then(refresh); });
  watch = { id, es };
}

function draw() {
  const { page, id } = parseRoute();
  const tab = page === 'r' || page === 'live' ? '' : page;
  $('#view').innerHTML = page === 'settings' ? viewSettings() : page === 'help' ? viewHelp() : page === 'agents' ? viewAgents() : page === 'live' ? viewActa(id) : viewRecordings(page === 'r' ? id : null);
  paintActa();
  attachHero();
  $('#acta-stream')?.addEventListener('scroll', (e) => { const s = e.target; if (s.scrollHeight - s.scrollTop - s.clientHeight < 80) $('#acta-latest').hidden = true; }, { passive: true });
  document.body.dataset.page = page || 'home';
  $('#top-back').hidden = !page;
  document.querySelectorAll('[data-tab]').forEach((a) => {
    if ((a.dataset.tab === 'home' ? '' : a.dataset.tab) === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  $('#record-fab').hidden = !!rec || !['', 'r', 'news'].includes(page);
  attachPlayer(page === 'r' ? id : null);
  follow(page === 'r' || page === 'live' ? id : null);
  if (page === 'settings') navigator.storage?.estimate?.().then((e) => { const el = $('#storage'); if (el) el.textContent = t('Using {used} of about {quota} available on this device.', { used: mb(e.usage), quota: mb(e.quota) }); });
  const r = (page === 'r' || page === 'live') && state.recordings.find((x) => x.id === id);
  const title = r ? (page === 'live' ? t('Live minutes: {name}', { name: r.name }) : r.name) : { settings: t('Settings'), help: t('Help'), agents: t('Agents') }[page];
  document.title = title ? `${title} · Notes` : 'Notes';
  $('#crumb').textContent = { settings: t('Settings'), help: t('Help'), agents: t('Agents'), live: t('Live minutes') }[page] ?? (r ? r.name : t('Recordings'));
}

// Background updates redraw the screen but keep what the user is typing, its cursor and focus.
function refresh() {
  const { page, id } = parseRoute();
  if (page === 'live' && $('#acta')?.dataset.id === id) return paintActa();
  refresh.full();
}
refresh.full = () => {
  const a = document.activeElement;
  if (a?.matches?.('select')) { refresh.pending = true; return; }
  const keep = a?.id && a.closest('#view') && a.matches('input, textarea') ? { id: a.id, value: a.value, s: a.selectionStart, e: a.selectionEnd } : null;
  const panel = $('#panel'), top = panel?.scrollTop;
  draw();
  if (top) { const p = $('#panel'); if (p) p.scrollTop = top; }
  if (!keep) return;
  const el = document.getElementById(keep.id);
  if (!el) return;
  el.value = keep.value;
  el.focus({ preventScroll: true });
  try { el.setSelectionRange(keep.s, keep.e); } catch { /* not a text input */ }
};

// Where you came from, so «back» returns to the previous screen, also in the installed app (no browser buttons).
const trail = [location.hash || '#/'];
function onTrail() {
  const h = location.hash || '#/';
  if (trail.at(-2) === h) trail.pop(); else if (trail.at(-1) !== h) trail.push(h);
}

function onNav() {
  onTrail();
  const prev = state.page;
  const { page, id } = parseRoute();
  if (prev === '') state.listScroll = scrollY;
  if (page === 'r' && id !== onNav.id) { state.dq = ''; state.tab = 'notes'; }
  onNav.id = id;
  state.page = page;
  // Entry motion only when the screen changes, not on every refresh (styles.css: #view[data-enter]).
  const view = $('#view');
  view.dataset.enter = '';
  clearTimeout(onNav.enter);
  onNav.enter = setTimeout(() => delete view.dataset.enter, 900);
  draw();
  if (page === 'news') openNews();
  if (page === 'agents' && state.tokens === null) api.tokens().then((t) => { state.tokens = t; refresh(); }, () => { state.tokens = []; refresh(); });
  if (page === '') load().then(refresh); // back on the list: show what teammates recorded meanwhile
  if (page === '' && !rec && $('#tour').hidden && state.me && store.get('toured', null) !== VERSION) startTour();
  if (!$('#tour').hidden) return;
  $('#view').focus({ preventScroll: true });
  scrollTo(0, page === '' ? state.listScroll : 0);
}

// ---------- toast, modal, news ----------

let toastTimer;
function toast(msg, link) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${link ? ` <a href="${esc(link.href)}">${esc(link.label)}</a>` : ''}`;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), link ? 7000 : 4000);
}

// Styled replacement for confirm(): resolves true when the main button is chosen.
function ask({ title, text, html, ok = t('OK'), cancel = t('Cancel'), danger = false }) {
  const d = $('#modal');
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html ?? `<p>${esc(text)}</p>`;
  $('#modal-actions').innerHTML = `${cancel ? `<button class="btn btn-ghost" value="cancel">${esc(cancel)}</button>` : ''}<button class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" value="ok">${esc(ok)}</button>`;
  d.returnValue = '';
  d.showModal();
  return new Promise((res) => d.addEventListener('close', () => res(d.returnValue === 'ok'), { once: true }));
}

function openNews() {
  $('#user-menu').hidePopover?.();
  $('#news-body').innerHTML = state.changelog.length ? state.changelog.map(loc).map((e, i) => `<article class="news${i === 0 ? ' is-latest' : ''}">
      <p class="news-meta"><span class="chip chip-ok">v${esc(e.version)}</span> <time datetime="${esc(e.date)}">${new Date(e.date + 'T12:00').toLocaleDateString(locale, { dateStyle: 'long' })}</time></p>
      <h3>${esc(e.title)}</h3>
      <ul>${e.items.map((it) => `<li><strong>${esc(it.title)}.</strong> ${esc(it.text)}</li>`).join('')}</ul></article>`).join('')
    : `<p class="muted">${t('Release notes are not available right now.')}</p>`;
  if (!$('#news').open) $('#news').showModal();
  const latest = state.changelog[0]?.version;
  if (latest) store.set('seenVersion', latest);
  updateDot();
}
function updateDot() {
  const latest = state.changelog[0]?.version;
  $('#news-dot').hidden = !latest || store.get('seenVersion', null) === latest;
}

// ---------- account & notifications ----------

function paintAccount() {
  if (!state.me) return;
  $('#avatar-initials').textContent = initials(state.me);
  $('#menu-initials').textContent = initials(state.me);
  $('#menu-name').textContent = personName(state.me);
  $('#menu-email').textContent = state.me;
  $('#menu-version').textContent = t('Notes {v} · powered by Memois', { v: VERSION });
}

const NICON = { live: ic('live', 'ic-live'), transcript: ic('transcript'), release: ic('bell') };
const forMe = (n) => (n.to === null || n.to === state.me) && n.except !== state.me && state.prefs[n.kind] !== false;

// Read = older than the last "mark all as read", or marked one by one since then (the server keeps both).
const isUnread = (n) => n.at > state.notifs.seenAt && !state.notifs.readIds?.includes(n.id);
// The server stores notices in English (agents read them too); the app shows them in its own language.
function notifText(n) {
  if (n.kind === 'live' && n.person) return { title: t('Live now'), body: t('{person} is recording: {name}', { person: n.person, name: n.name || t('a meeting') }) };
  // In English the release notice keeps the words it was announced with.
  const release = lang !== 'en' && n.kind === 'release' && state.changelog.find((e) => e.version === n.version);
  if (release) return { title: loc(release).title, body: t('Version {v}. See what changed in What’s new.', { v: n.version }) };
  return { title: t(n.title), body: n.body };
}
function paintBell() {
  const unread = state.notifs.items.filter(isUnread).length;
  const b = $('#bell-badge');
  b.hidden = !unread;
  b.textContent = unread > 9 ? '9+' : unread;
  $('#bell').setAttribute('aria-label', unread ? tn(unread, 'Notifications, {n} unread', 'Notifications, {n} unread') : t('Notifications'));
  $('#bell-all').hidden = !unread;
  bellList(); // cheap (50 at most), and keeps an open panel in step
}
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.6 5.2 12.3 3.8 13.7l5.7 5.7L20.6 8.3l-1.4-1.4z"/></svg>';
function bellList() {
  const items = state.notifs.items;
  $('#bell-list').innerHTML = items.length ? `<ul class="notif-list">${items.map((n) => {
    const x = notifText(n), unread = isUnread(n);
    return `<li class="notif-row"><a class="notif${unread ? ' is-unread' : ''} notif-${esc(n.kind)}" href="${esc(n.url || '#/')}" data-notif="${esc(n.id)}">
      <span class="notif-icon">${NICON[n.kind] ?? NICON.release}</span><span><strong>${esc(x.title)}</strong><span>${esc(x.body)}</span><time>${ago(n.at)}</time></span></a>
      ${unread ? `<button class="icon-btn notif-read" type="button" data-action="notif-read" data-id="${esc(n.id)}" aria-label="${esc(t('Mark as read'))}" title="${esc(t('Mark as read'))}">${CHECK}</button>` : ''}</li>`;
  }).join('')}</ul>`
    : `<p class="empty-small">${t('Nothing yet. You will see live meetings, ready transcripts and new versions here.')}</p>`;
}
// id: one notice; none: all of them. Shown at once; put back if the server cannot save it.
async function markRead(id) {
  const before = state.notifs;
  state.notifs = id ? { ...before, readIds: [...(before.readIds ?? []), id] }
    : { ...before, seenAt: Math.max(Date.now(), ...before.items.map((n) => n.at)), readIds: [] };
  paintBell();
  try { await api.seen(id); } catch (err) {
    state.notifs = before;
    paintBell();
    toast(err.api ? err.message : t('Could not save. Check your connection.'));
  }
}
async function loadNotifs() {
  try { state.notifs = await api.notifications(); paintBell(); } catch { /* offline: keep the last ones */ }
}
function listenNotifs() {
  const es = new EventSource('api/notifications/events');
  es.addEventListener('notification', (e) => {
    const n = JSON.parse(e.data);
    if (!forMe(n)) return;
    state.notifs.items = [n, ...state.notifs.items.filter((x) => x.id !== n.id)].slice(0, 50);
    paintBell();
    if (n.kind === 'live' || n.kind === 'transcript') load().then(refresh);
    if (document.visibilityState === 'visible') {
      const x = notifText(n);
      if (n.kind === 'live') toast(x.body, { href: n.url, label: t('Follow live') });
      if (n.kind === 'transcript' && parseRoute().id !== n.url?.split('/').pop()) toast(`${x.title}: ${x.body}`, { href: n.url, label: t('Open') });
      if (n.kind === 'release') toast(x.title, { href: '#/news', label: t("What's new") });
    } else if (n.kind !== 'release') {
      const x = notifText(n);
      notify(x.title, x.body, n.url);
    }
  });
}

// icon: the Notes tile next to the text; badge: the status bar glyph on Android (alpha only). The app that
// "sends" it is the browser unless Notes is installed: then the system shows the Notes icon there too.
async function notify(title, body, url) {
  if (!store.get('notify', false) || !canNotify() || Notification.permission !== 'granted') return;
  const opts = { body, icon: new URL('icons/icon-192.png', location.href).href, badge: new URL('icons/mark-128.png', location.href).href, tag: url || 'notes', data: { url: './' + (url || '') } };
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) reg.showNotification(title, opts);
  else new Notification(title, opts);
}

async function enableNotifications() {
  store.set('notifyAsked', true);
  if (!canNotify()) return refresh();
  const p = await Notification.requestPermission();
  store.set('notify', p === 'granted');
  toast(p === 'granted' ? t('Notifications are on.') : t('Notifications were not allowed.'));
  refresh();
}

// ---------- recording ----------

function chooseSource() {
  if (!canRecordSystem()) return startRecording(false);
  $('#source').hidden = false;
  $('.shell').inert = true;
  $('#record-fab').hidden = true;
  $('#source [data-action=record-system]').focus();
}

function closeSource() {
  $('#source').hidden = true;
  $('.shell').inert = false;
  $('#record-fab').hidden = !['', 'r'].includes(parseRoute().page);
}

// Device sound: the browser asks which tab or screen to share; only its audio is kept.
async function systemAudio() {
  let display;
  try {
    display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: 'include', selfBrowserSurface: 'exclude' });
  } catch (err) {
    toast(err.name === 'NotAllowedError' ? t('Sharing was cancelled. Nothing was recorded.') : t('Could not capture the device sound: {why}', { why: err.message }));
    return null;
  }
  if (!display.getAudioTracks().length) {
    display.getTracks().forEach((t) => t.stop());
    toast(t('No sound was shared. Choose the tab or screen with the call and turn on “Share audio”.'));
    return null;
  }
  return display;
}

async function startRecording(withSystem) {
  closeSource();
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return toast(t('Recording needs a secure (https) connection and an up-to-date browser.'));
  }
  // The audio graph is created during the tap, before the share picker, so the browser lets it run (as Matrix does).
  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  const display = withSystem ? await systemAudio() : null;
  if (withSystem && !display) { ctx.close(); return; }
  let mic;
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    display?.getTracks().forEach((t) => t.stop());
    ctx.close();
    return toast(err.name === 'NotAllowedError' ? t('Microphone access was denied. Allow it in your browser settings and try again.') : t('Could not use the microphone: {why}', { why: err.message }));
  }
  // bus = everything being recorded (microphone + shared sound). It feeds the file, the orb and the live transcript.
  const bus = ctx.createGain();
  ctx.createMediaStreamSource(mic).connect(bus);
  let stream = mic;
  if (display) {
    ctx.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(bus);
    const out = ctx.createMediaStreamDestination();
    bus.connect(out);
    stream = out.stream;
  }
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  bus.connect(an);
  const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const now = new Date();
  const r = { id: crypto.randomUUID(), createdAt: now.getTime(), name: t('Meeting {date}', { date: fmtDate(now) }), autoName: true, durationMs: 0, mimeType: mr.mimeType || mimeType || 'audio/webm', status: 'recording', source: display ? 'mic+system' : 'mic' };
  await db.put(r);
  rec = {
    mr, stream, mic, display, ctx, an, r, seq: 0, startedAt: performance.now(), pending: Promise.resolve(), lastSound: performance.now(), level: 0,
    paused: false, pausedMs: 0, pausedAt: 0, share: store.get('share', true), commands: store.get('commands', true),
    live: { segments: new Map(), dirty: new Set(), partial: '', sentPartial: '', state: 'connecting' },
  };
  const cur = rec;
  // Time recorded so far, pauses left out: it matches the audio file and the live transcript.
  cur.clock = () => performance.now() - cur.startedAt - cur.pausedMs - (cur.pausedAt ? performance.now() - cur.pausedAt : 0);
  mr.ondataavailable = (ev) => {
    if (!ev.data.size) return;
    const seq = cur.seq++;
    cur.pending = cur.pending.then(() => db.putChunk(r.id, seq, ev.data));
  };
  mic.getAudioTracks()[0]?.addEventListener('ended', () => stopRecording(t('The microphone stopped, maybe another app took it. What was recorded is saved.')));
  display?.getAudioTracks()[0]?.addEventListener('ended', () => stopRecording(t('Screen sharing stopped, so the recording stopped too. What was recorded is saved.')));
  mr.start(1000);
  openRecorder();
  startLive(ctx, bus, cur.clock, {
    partial: (t) => { cur.live.partial = t; paintLive(); },
    segment: (s) => { cur.live.segments.set(s.i, s); cur.live.dirty.add(s.i); paintLive(); },
    state: (s, why) => { cur.live.state = s; paintLiveState(why); },
  }).then((stop) => { if (rec === cur) { cur.stopLive = stop; stop.pause(cur.paused); } else stop(); }, (err) => { cur.live.state = 'off'; paintLiveState(err.message); });
  cur.sync = setInterval(() => syncLive(cur), 2000);
}

// Sends new live lines to the server, which shares them with teammates and agents and asks Cortex for notes.
async function syncLive(cur, final = false) {
  const L = cur.live;
  if (!navigator.onLine || L.gone || L.syncing) return;
  // Also every 15 s with nothing new, so followers know the recorder is still there (a pause, a silence).
  if (!L.dirty.size && L.partial === L.sentPartial && !final && cur.r.liveSent && !L.flags && Date.now() - (L.sentAt ?? 0) < 15000) return;
  L.syncing = true;
  const sent = [...L.dirty];
  L.flags = false;
  try {
    cur.r.durationMs = Math.round(cur.clock());
    await api.live(cur.r, { segments: sent.map((i) => L.segments.get(i)), partial: final ? '' : L.partial, durationMs: cur.r.durationMs, paused: cur.paused, share: cur.share, commands: cur.commands });
    sent.forEach((i) => L.dirty.delete(i));
    L.sentPartial = L.partial;
    L.sentAt = Date.now();
    if (!cur.r.liveSent) { cur.r.liveSent = true; watchOwnNotes(cur); }
  } catch (err) {
    L.flags = true;
    if (err.status === 409 || err.status === 403) L.gone = true;
  } finally {
    L.syncing = false;
  }
}

function watchOwnNotes(cur) {
  cur.es = new EventSource(`api/recordings/${cur.r.id}/events`);
  cur.es.addEventListener('recording', (e) => {
    if (rec !== cur) return;
    cur.view = JSON.parse(e.data);
    paintLive();
  });
}

// The recorder's own lines (they show before they reach the server) with the server's names, notes and viewers.
function paintLive() {
  const cur = rec;
  if (!cur) return;
  const segments = [...cur.live.segments.values()].sort((a, b) => a.i - b.i);
  const v = cur.view ?? {};
  const f = {
    ...cur.r, ...v, id: cur.r.id, owner: state.me, createdAt: cur.r.createdAt, status: 'live', paused: cur.paused, share: cur.share, commands: cur.commands,
    durationMs: cur.clock(), live: { segments, partial: cur.live.partial, events: v.live?.events ?? [] },
  };
  const parts = segments.flatMap((s) => s.parts);
  const box = $('#live-text');
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const why = cur.live.why;
  const off = cur.live.state !== 'off' ? '' : `<p class="hint">${why ? t('The live preview is not available ({why}). The recording continues and the full transcript arrives after you stop.', { why: esc(tErr(why)) }) : t('The live preview is not available. The recording continues and the full transcript arrives after you stop.')}</p>`;
  setHtml(box, streamHtml(f, parts, paintLive.seen ?? 0) + off);
  paintLive.seen = parts.length;
  if (near) box.scrollTop = box.scrollHeight;
  setHtml($('#rec-speakers'), speakersHtml(f, parts));
  setHtml($('#rec-bar'), liveBarHtml(f) + usageHtml(f));
  setHtml($('#live-notes'), minutesHtml(f, parts));
}
function paintLiveState(why) {
  if (!rec) return;
  const s = rec.live.state;
  rec.live.why = why;
  const el = $('#live-state');
  el.className = `chip ${s === 'on' ? 'chip-live' : s === 'off' ? 'chip-warn' : 'chip-busy'}`;
  el.innerHTML = s === 'on' ? `<i class="live" aria-hidden="true"></i>${t('Live')}` : s === 'off' ? t('Off') : t('Connecting…');
  paintLive();
}

function paintRecControls() {
  const cur = rec;
  if (!cur) return;
  $('#rec-pause').textContent = cur.paused ? t('Resume') : t('Pause');
  $('#rec-pause').setAttribute('aria-pressed', String(cur.paused));
  $('#rec-title').lastChild.textContent = cur.paused ? t('Paused') : cur.display ? t('Recording mic + device sound') : t('Recording');
  document.querySelectorAll('[data-rec-flag]').forEach((el) => { el.checked = !!cur[el.dataset.recFlag]; });
  if (cur.clock) paintRecTime(cur);
}

function openRecorder() {
  $('#recorder').hidden = false;
  $('.shell').inert = true;
  $('#record-fab').hidden = true;
  $('#rec-hint').classList.remove('is-warn');
  $('#rec-hint').textContent = recHint();
  paintLive.seen = 0;
  paintRecControls();
  paintLiveState();
  $('#recorder .btn-stop').focus();
  keepAwake();
  const cur = rec;
  const buf = new Float32Array(cur.an.fftSize);
  const tick = () => {
    if (rec !== cur) return;
    cur.an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    if (rms > 0.01) cur.lastSound = performance.now();
    cur.level = Math.min(1, rms * 6);
    cur.raf = requestAnimationFrame(tick);
  };
  tick();
  cur.orbStop = orb($('#rec-orb'), { level: () => cur.level, dots: 620 });
  cur.timer = setInterval(() => paintRecTime(cur), 500);
}

function paintRecTime(cur) {
  $('#rec-time').textContent = fmtDur(cur.clock());
  const silent = !cur.paused && performance.now() - cur.lastSound > 10000;
  const hint = $('#rec-hint');
  hint.classList.toggle('is-warn', silent || cur.paused);
  hint.textContent = cur.paused ? t('Paused: nothing is recorded until you resume.') : silent ? t('No sound for 10 seconds. Check that the microphone is not covered or muted.') : recHint();
}

const recHint = () => rec?.display ? t('Recording your microphone and the shared tab or screen. Keep sharing until you stop.')
  : isMobile() ? t('Keep Notes open while you record. Phones only record the microphone: put calls on speaker.')
  : t('Keep Notes open while you record. The screen stays on.');

async function keepAwake() {
  try { if (rec) rec.wake = await navigator.wakeLock?.request('screen'); } catch { /* not supported or not allowed */ }
}

async function endSession() {
  const cur = rec;
  if (cur.mr.state !== 'inactive') await new Promise((res) => { cur.mr.addEventListener('stop', res, { once: true }); cur.mr.stop(); });
  cur.stopLive?.();
  clearInterval(cur.sync);
  clearInterval(cur.timer);
  cancelAnimationFrame(cur.raf);
  cur.orbStop?.();
  cur.es?.close();
  [cur.stream, cur.mic, cur.display].forEach((s) => s?.getTracks().forEach((t) => t.stop()));
  cur.ctx.close().catch(() => {});
  cur.wake?.release().catch(() => {});
  await cur.pending;
  rec = null;
  $('#recorder').hidden = true;
  $('.shell').inert = false;
  $('#rec-time').textContent = '0:00';
  ['#live-text', '#live-notes', '#rec-speakers', '#rec-bar'].forEach((s) => setHtml($(s), ''));
  return cur;
}

async function stopRecording(reason) {
  if (!rec || rec.stopping) return;
  rec.stopping = true;
  const cur = await endSession();
  await syncLive(cur, true); // last lines, so teammates see the whole live transcript
  const r = cur.r;
  r.durationMs = Math.round(cur.clock());
  delete r.liveSent;
  const saved = await seal(r);
  await load({ remote: false });
  if (!saved) { draw(); return toast(t('Nothing was recorded.')); }
  navigator.storage?.persist?.();
  location.hash = '#/r/' + r.id;
  draw();
  toast(reason || (navigator.onLine ? t('Recording saved. Uploading it; the transcript and notes follow.') : t('Recording saved on this device. It uploads when you are back online.')));
  if (reason && document.visibilityState === 'hidden') notify(t('Recording stopped'), reason, r.id);
  uploadLocal(r.id);
}

async function discardRecording() {
  if (!rec || rec.stopping) return;
  if (!(await ask({ title: t('Discard this recording?'), text: t('The audio and the live transcript will be deleted for everyone.'), ok: t('Discard'), danger: true }))) return;
  if (!rec || rec.stopping) return;
  rec.stopping = true;
  const cur = await endSession();
  await db.remove(cur.r.id);
  if (cur.r.liveSent) api.remove(cur.r.id).catch(() => {});
  await load({ remote: false });
  draw();
  $('#record-fab').focus();
  toast(t('Recording discarded.'));
}

// ---------- tour ----------

const TOUR = [
  { el: '#record-fab', title: t('Record'), text: t('Tap the red orb to record a meeting. On a computer you can add the sound of a call. Your teammates can follow it live.') },
  { el: '[data-tour=search]', title: t('Search everything'), text: t('Find any recording by its name, a word in the transcript or the person who made it.') },
  { el: '.filters', title: t('Filters'), text: t('Narrow the list by person, date and status. Recordings come newest first, grouped by day, a page at a time.') },
  { el: '#bell', title: t('Notifications'), text: t('Live meetings, ready transcripts and new versions of Notes. Mark them as read one by one or all at once.') },
  { el: '#avatar', title: t('Your menu'), text: t("What's new, this tour, settings and sign out.") },
  { el: '[data-tab=agents]', title: t('Agents'), text: t('Give an agent a read-only token so it can follow meetings live.') },
];
let tourIndex = -1;

async function startTour() {
  if (rec) return;
  $('#user-menu').hidePopover?.();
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
  $('#tour-step').textContent = t('{i} of {n}', { i: i + 1, n: visible.length });
  $('#tour-title').textContent = visible[i].title;
  $('#tour-text').textContent = visible[i].text;
  $('#tour-next').textContent = i === visible.length - 1 ? t('Done') : t('Next');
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
  store.set('toured', VERSION);
  $('#view').focus({ preventScroll: true });
}

// ---------- install & updates ----------

async function install() {
  const p = state.installPrompt;
  if (!p) return;
  p.prompt();
  const { outcome } = await p.userChoice;
  state.installPrompt = null;
  if (outcome !== 'accepted') toast(t('You can install Notes later from Settings.'));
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

// Notes used to live at memois.internal. Each address keeps its own device outbox, so the old one
// moves to notes.internal only when nothing is waiting to upload there. An installed app stays put: another
// host is outside its scope, so the phone would show it with the browser's address bar.
async function moveHost() {
  if (!location.hostname.startsWith('memois.') || isStandalone()) return;
  if ((await db.all()).length) return toast(t('Notes now lives at notes.internal.themindfactory.es. This device moves there once its recordings upload.'));
  location.replace(location.href.replace('//memois.', '//notes.'));
}

async function audioFile(id) {
  const r = state.recordings.find((x) => x.id === id);
  const blob = r && (await audioBlob(id).catch(() => null));
  if (!blob) { toast(t('The audio file is missing.')); return null; }
  const ext = r.mimeType.includes('mp4') ? 'm4a' : 'webm';
  return new File([blob], `${r.name.replace(/[\\/:*?"<>|]+/g, '-')}.${ext}`, { type: r.mimeType.split(';')[0] });
}

// Sharing needs a fresh tap, and fetching a long recording can outlast it (the browser then refuses
// silently). So: "Preparing…" while it downloads; if the tap has expired by then, the button turns into
// "Ready: tap to share" and the next tap shares straight away.
const READY = t('Ready: tap to share');
const ready = new Map(); // 'action:id' -> { payloads, files, text }
function label(el, text) {
  const b = document.querySelector(`[data-action="${el.dataset.action}"][data-id="${el.dataset.id}"] .lbl`);
  if (!b) return;
  b.dataset.label ??= b.textContent;
  b.textContent = text ?? b.dataset.label;
  b.parentElement.classList.toggle('is-busy', text != null);
}
async function shareOrDownload(el, prepare) {
  const key = `${el.dataset.action}:${el.dataset.id}`;
  let p = ready.get(key);
  if (!p) {
    label(el, t('Preparing…'));
    p = await prepare();
    if (!p) return label(el, null);
    if (navigator.userActivation && !navigator.userActivation.isActive && p.payloads.some((d) => navigator.canShare?.(d))) {
      ready.set(key, p);
      label(el, READY);
      return toast(t('Ready. Tap again to share it.'));
    }
  }
  ready.delete(key);
  for (const data of p.payloads) {
    if (!navigator.canShare?.(data)) continue;
    try { await navigator.share(data); return label(el, null); } catch (e) {
      if (e.name === 'AbortError') return label(el, null);
      if (e.name === 'NotAllowedError') { ready.set(key, p); label(el, READY); return toast(t('Ready. Tap again to share it.')); }
    }
  }
  label(el, null);
  p.files.forEach(download);
  if (!p.text) return toast(t('Audio saved to your downloads.'));
  try { await navigator.clipboard.writeText(p.text); toast(t('Audio and notes downloaded. The text is also copied.')); } catch { toast(t('Audio and notes downloaded.')); }
}

function download(file) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function shareText(r, f) {
  const n = f.notes;
  const out = [r.name, fmtDate(r.createdAt), ''];
  if (n) {
    out.push(t('SUMMARY'), n.summary, '');
    if (n.keyPoints.length) out.push(t('KEY POINTS'), ...n.keyPoints.map((k) => `- ${k}`), '');
    if (n.decisions.length) out.push(t('DECISIONS'), ...n.decisions.map((d) => `- ${d.text}`), '');
    if (n.tasks.length) out.push(t('TASKS'), ...n.tasks.map((k) => `- ${k.title}${k.owner ? ` (${k.owner})` : ''}${k.due ? `, ${t('due {date}', { date: k.due })}` : ''}`), '');
  }
  const parts = partsOf(f);
  out.push(t('TRANSCRIPT'), parts.length ? parts.map((u) => `[${fmtDur(u.start)}] ${spkName(f, u.speaker)}: ${u.text}`).join('\n\n') : f.transcript?.text ?? '');
  return out.join('\n');
}

// ---------- events ----------

const actions = {
  back(el, e) { e?.preventDefault(); if (trail.length > 1) history.back(); else location.hash = '#/'; },
  record: chooseSource,
  'acta-pane'(el) {
    state.actaPane = el.dataset.pane;
    $('.acta-grid').dataset.pane = state.actaPane;
    document.querySelectorAll('.acta-switch [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b === el)));
    paintActa();
    if (state.actaPane === 'transcript') { const s = $('#acta-stream'); s.scrollTop = s.scrollHeight; }
  },
  'acta-latest'() { const s = $('#acta-stream'); s.scrollTo({ top: s.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); },
  'record-system': () => startRecording(true),
  'record-mic': () => startRecording(false),
  'source-cancel': () => { closeSource(); $('#record-fab').focus(); },
  stop: () => stopRecording(),
  // A pause stops the file and the live transcript; everyone following sees «Paused».
  'rec-pause'() {
    const cur = rec;
    if (!cur || cur.stopping) return;
    cur.paused = !cur.paused;
    if (cur.paused) { cur.mr.pause(); cur.pausedAt = performance.now(); }
    else { cur.mr.resume(); cur.pausedMs += performance.now() - cur.pausedAt; cur.pausedAt = 0; cur.lastSound = performance.now(); }
    cur.stopLive?.pause(cur.paused);
    cur.live.flags = true;
    paintRecControls();
    paintLive();
    syncLive(cur);
  },
  async 'rename-speaker'(el) {
    const { id, spk } = el.dataset;
    const known = (rec?.r.id === id ? rec.view : state.full[id])?.speakerNames?.[spk] ?? '';
    const asked = ask({ title: t('Who is speaker {s}?', { s: spk }), html: `<div class="row row-input"><label class="sr-only" for="spk-name">${t('Name')}</label><input id="spk-name" type="text" maxlength="60" autocomplete="off" value="${esc(known)}"></div><p class="hint">${t('Everyone sees this name, now and in the final transcript.')}</p>`, ok: t('Save') });
    const input = $('#spk-name');
    input.select();
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#modal').close('ok'); } });
    if (!(await asked)) return;
    try {
      const r = await api.renameSpeaker(id, spk, input.value.trim());
      if (rec?.r.id === id) { rec.view = r; paintLive(); }
      merge(r);
    } catch (err) { toast(err.api ? err.message : t('Could not save. Check your connection.')); }
  },
  discard: discardRecording,
  transcribe: async (el) => {
    if (!navigator.onLine) return toast(t('You are offline. Transcribe when you are back online.'));
    try { await merge(await api.transcribe(el.dataset.id)); } catch (err) { toast(err.api ? err.message : t('Could not reach the TMF server. Try again.')); }
  },
  notes: async (el) => {
    try { await merge(await api.notes(el.dataset.id)); } catch (err) { toast(err.api ? err.message : t('Could not reach the TMF server. Try again.')); }
  },
  upload: (el) => uploadLocal(el.dataset.id),
  seek: (el) => player.p?.seek(Number(el.dataset.ms)),
  tab: (el) => { state.tab = el.dataset.tabKey; const r = state.recordings.find((x) => x.id === parseRoute().id); if (r) $('#d-panels').innerHTML = panelsHtml({ ...r, ...(state.full[r.id] ?? {}), local: r.local }); $('#tab-' + state.tab)?.focus(); },
  'clear-filters'() { state.q = ''; state.f = { who: '', when: '', status: '' }; store.set('filters', state.f); state.pg = 1; $('#q').value = ''; document.querySelectorAll('[data-filter]').forEach((x) => { x.value = ''; }); renderList(); $('#q').focus(); },
  page(el) { state.pg = Number(el.dataset.pg); renderList(); $('.finder')?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); },
  'focus-search'() { $('#q')?.focus(); },
  news: openNews,
  'save-audio': (el) => shareOrDownload(el, async () => {
    const file = await audioFile(el.dataset.id);
    return file && { payloads: [{ files: [file], title: file.name }], files: [file] };
  }),
  // Sends the audio file and a text file with the notes and transcript. Where the browser cannot share
  // files, it downloads both and copies the text.
  share: (el) => shareOrDownload(el, async () => {
    const r = state.recordings.find((x) => x.id === el.dataset.id);
    const f = { ...r, ...(state.full[r?.id] ?? {}) };
    if (!f.transcript) { toast(t('The transcript is still loading. Try again in a moment.')); return null; }
    const text = shareText(r, f);
    const file = await audioFile(r.id);
    if (!file) return null;
    const textFile = new File([text], file.name.replace(/\.\w+$/, '.txt'), { type: 'text/plain' });
    return { payloads: [{ files: [file, textFile], title: r.name, text }, { files: [file, textFile], title: r.name }], files: [file, textFile], text };
  }),
  async delete(el) {
    const r = state.recordings.find((x) => x.id === el.dataset.id);
    if (!r || !(await ask({ title: t('Delete this recording?'), text: t('“{name}”, its transcript and notes will be deleted for everyone at TMF. This cannot be undone.', { name: r.name }), ok: t('Delete'), danger: true }))) return;
    try {
      if (r.local) await db.remove(r.id);
      else { await api.remove(r.id); state.server = state.server.filter((x) => x.id !== r.id); }
    } catch (err) { return toast(err.api ? err.message : t('Could not reach the TMF server. Try again.')); }
    await load({ remote: false });
    location.hash = '#/';
    toast(t('Recording deleted.'));
  },
  async 'create-token'() {
    const name = $('#token-name').value.trim() || t('Agent');
    try {
      const tk = await api.createToken(name);
      state.tokens = [...(state.tokens ?? []), tk];
      refresh();
      await ask({
        title: t('Your new token'), ok: t('Done'), cancel: null,
        html: `<p>${t('Copy it now: Notes only shows it once. Give it to the agent as an environment variable.')}</p>
          <label class="sr-only" for="new-token">${t('Token')}</label><input id="new-token" class="mono-input" type="text" readonly value="${esc(tk.token)}">
          <button class="btn btn-ghost btn-small" type="button" data-action="copy-token">${t('Copy')}</button>`,
      });
    } catch (err) { toast(err.api ? err.message : t('Could not reach the TMF server. Try again.')); }
  },
  async 'copy-token'() {
    const input = $('#new-token');
    try { await navigator.clipboard.writeText(input.value); toast(t('Token copied.')); } catch { input.select(); }
  },
  async 'revoke-token'(el) {
    if (!(await ask({ title: t('Revoke this token?'), text: t('Agents using “{name}” lose access straight away.', { name: el.dataset.name }), ok: t('Revoke'), danger: true }))) return;
    try { await api.revokeToken(el.dataset.id); state.tokens = state.tokens.filter((k) => k.id !== el.dataset.id); refresh(); toast(t('Token revoked.')); } catch (err) { toast(err.api ? err.message : t('Could not reach the TMF server. Try again.')); }
  },
  'notify-on': enableNotifications,
  'notify-no': () => { store.set('notifyAsked', true); refresh(); },
  'notify-off': () => { store.set('notify', false); refresh(); },
  'notify-test': () => notify('Notes', t('Notifications are working.'), '#/settings'),
  'notif-read': (el) => markRead(el.dataset.id),
  'notif-read-all': () => markRead(null),
  install,
  'dismiss-install': () => { store.set('installDismissed', true); refresh(); },
  tour: startTour,
  'tour-next': () => showStep(tourIndex + 1),
  'tour-end': endTour,
  update() {
    if (rec) return toast(t('Finish the recording first, then update.'));
    state.waiting?.postMessage('skipWaiting');
  },
};

// Matrix panels light up under a mouse or trackpad pointer (styles.css reads --mx/--my).
document.addEventListener('pointermove', (e) => {
  const el = e.pointerType === 'mouse' && e.target.closest?.('.card, .item, .tabs');
  if (!el) return;
  const box = el.getBoundingClientRect();
  el.style.setProperty('--mx', `${e.clientX - box.left}px`);
  el.style.setProperty('--my', `${e.clientY - box.top}px`);
}, { passive: true });

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close-menu]')) $('#user-menu').hidePopover?.();
  const n = e.target.closest('[data-notif]');
  if (n) {
    if (state.notifs.items.some((x) => x.id === n.dataset.notif && isUnread(x))) markRead(n.dataset.notif);
    $('#bell-panel').hidePopover?.();
    if (n.getAttribute('href') === '#/news') { e.preventDefault(); openNews(); }
  }
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled || el.getAttribute('aria-busy') === 'true') return;
  const run = actions[el.dataset.action]?.(el, e);
  // Every async action: its own button shows a spinner and ignores taps until it settles (no double uploads,
  // shares or deletes). A repaint may replace the button meanwhile; then there is nothing to restore.
  if (run instanceof Promise && el.matches('button')) {
    el.setAttribute('aria-busy', 'true');
    run.catch(() => {}).finally(() => el.removeAttribute('aria-busy'));
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  const { id } = parseRoute();
  if (el.id === 'q') { state.q = el.value; state.pg = 1; renderList(); }
  if (el.id === 'dq') {
    state.dq = el.value;
    const r = state.recordings.find((x) => x.id === id);
    if (r) $('#d-panels').innerHTML = panelsHtml({ ...r, ...(state.full[r.id] ?? {}), local: r.local });
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.pref) {
    const k = el.dataset.pref, prev = state.prefs;
    state.prefs = { ...prev, [k]: el.checked };
    el.disabled = true;
    api.savePrefs({ [k]: el.checked })
      .then((p) => { state.prefs = p; loadNotifs(); toast(t('Notification settings saved.')); },
        (err) => { state.prefs = prev; el.checked = !!prev[k]; toast(err.api ? err.message : t('Could not save. Check your connection.')); })
      .finally(() => { el.disabled = false; });
  }
  if (el.dataset.filter) { state.f = { ...state.f, [el.dataset.filter]: el.value }; store.set('filters', state.f); state.pg = 1; renderList(); }
  if (el.id === 'name') api.rename(el.dataset.id, el.value.trim() || t('Untitled meeting')).then(merge, (err) => toast(err.api ? err.message : t('Could not rename. Check your connection.')));
  if (el.id === 'lang' && el.value !== lang) { setLang(el.value); location.reload(); }
  if (el.dataset.recFlag && rec) { rec[el.dataset.recFlag] = el.checked; store.set(el.dataset.recFlag, el.checked); rec.live.flags = true; paintLive(); syncLive(rec); }
});

document.addEventListener('focusout', () => {
  if (refresh.pending) setTimeout(() => { refresh.pending = false; refresh(); });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#tour').hidden) endTour();
  // Arrow keys move between the recording's section tabs.
  if (e.target.closest?.('.acta-switch') && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
    const other = [...document.querySelectorAll('.acta-switch [role=tab]')].find((t) => t !== e.target);
    other.click();
    other.focus();
  } else if (e.target.matches?.('[role=tab]') && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
    const i = TABS.findIndex(([k]) => k === state.tab);
    const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
    actions.tab({ dataset: { tabKey: next } });
  }
});

$('#news').addEventListener('close', () => { if (parseRoute().page === 'news') history.replaceState(null, '', '#/'); });

addEventListener('resize', () => { if (!$('#tour').hidden) showStep(tourIndex); });
addEventListener('hashchange', onNav);
// Closing or reloading the tab ends the recording (what was recorded stays on the device): ask first.
addEventListener('beforeunload', (e) => { if (rec) e.preventDefault(); });

// Pull down from the top to refresh, as native apps do: the installed iPhone app has no reload button.
(() => {
  const ptr = $('#ptr'), PULL = 70;
  let y0 = null, dy = 0, busy = false;
  const scrolled = (el) => { for (; el && el !== document.body; el = el.parentElement) if (el.scrollTop > 0) return true; return scrollY > 0; };
  addEventListener('touchstart', (e) => {
    y0 = !busy && !rec && e.touches.length === 1 && !document.querySelector('dialog[open], .recorder:not([hidden]), :popover-open') && !scrolled(e.target) ? e.touches[0].clientY : null;
    dy = 0;
  }, { passive: true });
  addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    ptr.style.setProperty('--pull', `${Math.min(dy, 120)}px`);
    ptr.classList.toggle('is-ready', dy > PULL);
    ptr.hidden = dy < 8;
  }, { passive: true });
  addEventListener('touchend', async () => {
    if (y0 === null) return;
    y0 = null;
    if (dy <= PULL) { ptr.hidden = true; return; }
    busy = true;
    ptr.classList.add('is-busy');
    try {
      await Promise.all([load(), loadNotifs()]);
      refresh();
      navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {});
    } catch { toast(t('Could not refresh. Check your connection.')); }
    busy = false;
    ptr.classList.remove('is-busy', 'is-ready');
    ptr.hidden = true;
  });
})();
addEventListener('online', async () => { await load(); refresh(); uploadPending(); loadNotifs(); });
addEventListener('offline', refresh);
addEventListener('beforeunload', (e) => { if (rec) e.preventDefault(); });
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installPrompt = e; refresh(); });
addEventListener('appinstalled', () => { state.installPrompt = null; toast(t('Notes is installed.')); refresh(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (rec) return keepAwake();
  load().then(() => { refresh(); uploadPending(); }); // pick up what teammates recorded meanwhile
  loadNotifs();
});

// ---------- start ----------

// The changelog keeps each entry in both languages: { version, date, es: { title, items }, en: { … } }.
const loc = (e) => ({ ...e, ...(e[lang] ?? e.en) });

async function init() {
  translateStatic(document.documentElement);
  let recovered = 0;
  for (const r of await db.all()) {
    if (r.status === 'recording' && (await seal(r, true))) recovered++;
    // Anything else on this device goes to the team server; its audio is kept until it uploads.
    else if (r.status !== 'recording' && r.status !== 'pending') await db.put({ ...r, status: 'pending', error: null });
  }
  await load();
  state.page = parseRoute().page;
  onNav.id = parseRoute().id;
  draw();
  orb($('#record-fab canvas'), { dots: 260 });
  living($('#ambient'), { scale: 0.16, calm: 0, speed: 0.7 }); // the blurred backdrop of every screen
  if (recovered) toast(tn(recovered, 'Recovered an unfinished recording.', 'Recovered {n} unfinished recordings.'));
  registerServiceWorker();
  uploadPending();
  loadNotifs();
  listenNotifs();
  moveHost();
  fetch('changelog.json').then((r) => r.json()).then((c) => {
    state.changelog = c;
    updateDot();
    paintBell(); // release notices take their title from the changelog
    if (parseRoute().page === 'news') openNews();
  }).catch(() => {});
  if (parseRoute().page === 'agents') api.tokens().then((t) => { state.tokens = t; refresh(); }, () => {});
  if (store.get('toured', null) !== VERSION && parseRoute().page === '') startTour(); // a shared link opens first; the tour waits for the home screen
}

init();
