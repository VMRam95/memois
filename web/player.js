// The Notes audio player: one <audio> behind our own controls (play, ±15 s, scrubber, time, speed).
// The element is kept across re-renders so playback never stops when the screen updates.
import { t } from './i18n.js';
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const RATES = [1, 1.25, 1.5, 2, 0.75];
const ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4.2" height="14" rx="1.2"/><rect x="13.8" y="5" width="4.2" height="14" rx="1.2"/></svg>',
};

export function createPlayer(fallbackMs, onTime) {
  const el = document.createElement('div');
  el.className = 'player';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', t('Audio player'));
  el.innerHTML = `<button class="pl-play" type="button" aria-label="${t('Play')}" disabled>${ICON.play}</button>
    <button class="pl-skip" type="button" data-skip="-15" aria-label="${t('Back 15 seconds')}">−15</button>
    <div class="pl-track"><input class="pl-range" type="range" min="0" max="1000" value="0" step="1" aria-label="${t('Position')}" disabled>
      <p class="pl-times"><span class="pl-cur">0:00</span><span class="pl-dur">${fmt(fallbackMs / 1000)}</span></p></div>
    <button class="pl-skip" type="button" data-skip="15" aria-label="${t('Forward 15 seconds')}">+15</button>
    <button class="pl-rate" type="button" aria-label="${t('Playback speed {rate}×', { rate: 1 })}">1×</button>`;
  const audio = new Audio();
  audio.preload = 'metadata';
  const $ = (s) => el.querySelector(s);
  const range = $('.pl-range'), play = $('.pl-play');
  const dur = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : fallbackMs / 1000);
  let dragging = false;
  const paint = () => {
    const p = dur() ? audio.currentTime / dur() : 0;
    if (!dragging) range.value = Math.round(p * 1000);
    range.style.setProperty('--p', `${(range.value / 10).toFixed(1)}%`);
    $('.pl-cur').textContent = fmt(audio.currentTime);
    $('.pl-dur').textContent = fmt(dur());
    range.setAttribute('aria-valuetext', `${fmt(audio.currentTime)} of ${fmt(dur())}`);
  };
  const state = () => {
    const on = !audio.paused;
    play.innerHTML = on ? ICON.pause : ICON.play;
    play.setAttribute('aria-label', on ? t('Pause') : t('Play'));
    el.classList.toggle('is-playing', on);
  };
  audio.addEventListener('timeupdate', () => { paint(); onTime?.(audio.currentTime * 1000); });
  audio.addEventListener('play', state);
  audio.addEventListener('pause', state);
  audio.addEventListener('ended', state);
  audio.addEventListener('durationchange', paint);
  // MediaRecorder WebM has no duration until the file is scanned (same trick as Matrix's recordings).
  audio.addEventListener('loadedmetadata', () => {
    el.querySelectorAll('button, input').forEach((b) => { b.disabled = false; });
    if (Number.isFinite(audio.duration)) return paint();
    const restore = () => { if (Number.isFinite(audio.duration)) { audio.removeEventListener('durationchange', restore); audio.currentTime = 0; paint(); } };
    audio.addEventListener('durationchange', restore);
    try { audio.currentTime = Number.MAX_SAFE_INTEGER; } catch { /* keeps the recorded length */ }
  }, { once: true });

  play.addEventListener('click', () => (audio.paused ? audio.play().catch(() => {}) : audio.pause()));
  el.querySelectorAll('[data-skip]').forEach((b) => b.addEventListener('click', () => { audio.currentTime = Math.min(dur(), Math.max(0, audio.currentTime + Number(b.dataset.skip))); }));
  $('.pl-rate').addEventListener('click', (e) => {
    audio.playbackRate = RATES[(RATES.indexOf(audio.playbackRate) + 1) % RATES.length];
    e.currentTarget.textContent = `${audio.playbackRate}×`;
    e.currentTarget.setAttribute('aria-label', t('Playback speed {rate}×', { rate: audio.playbackRate }));
  });
  range.addEventListener('input', () => { dragging = true; range.style.setProperty('--p', `${range.value / 10}%`); $('.pl-cur').textContent = fmt((range.value / 1000) * dur()); });
  range.addEventListener('change', () => { dragging = false; audio.currentTime = (range.value / 1000) * dur(); });
  paint();

  return {
    el,
    setSrc(url) { audio.src = url; },
    seek(ms) { audio.currentTime = ms / 1000; paint(); audio.play().catch(() => {}); },
    stop() { audio.pause(); audio.removeAttribute('src'); audio.load(); },
  };
}
