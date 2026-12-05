// Live preview while recording: the recording's own audio (microphone, plus the shared tab or screen
// when there is one) goes to ElevenLabs Scribe live over a WebSocket with a single-use token from our
// server. Best effort: if it fails, the recording carries on and the upload still gets the full transcript.
import { t } from './i18n.js';
import { api } from './api.js';

const URL_BASE = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
const b64 = (buf) => { let s = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000)); return btoa(s); };

// words -> runs of the same speaker: [{ speaker: 'A', text, start (ms from recording start) }]
export function runs(words, letter, offsetMs) {
  const out = [];
  for (const w of words ?? []) {
    if (w.type === 'audio_event') continue;
    const speaker = w.speaker_id ? letter(w.speaker_id) : out.at(-1)?.speaker ?? null;
    const last = out.at(-1);
    if (last && last.speaker === speaker) last.text += w.text;
    else if (w.type !== 'spacing') out.push({ speaker, text: w.text, start: Math.round(offsetMs + (w.start ?? 0) * 1000) });
  }
  return out.map((p) => ({ ...p, text: p.text.trim() })).filter((p) => p.text);
}

// ctx: the recording's AudioContext; input: the node carrying what is being recorded; clock(): ms recorded so far
// (pauses left out, so live times match the audio). on.partial(text), on.segment({ i, parts }),
// on.state('connecting' | 'on' | 'off', message). Returns stop(), with stop.pause(true | false).
export async function startLive(ctx, input, clock, on) {
  await ctx.audioWorklet.addModule('pcm-worklet.js');
  const node = new AudioWorkletNode(ctx, 'pcm16');
  const mute = ctx.createGain();
  mute.gain.value = 0;
  input.connect(node).connect(mute).connect(ctx.destination); // pulled by the graph, never heard

  const ids = [];
  const letter = (sid) => { if (!ids.includes(sid)) ids.push(sid); return String.fromCharCode(65 + (ids.indexOf(sid) % 26)); };
  let ws = null, base = 0, top = -1, offset = 0, stopped = false, failures = 0, paused = false;
  let pend = null; // the last partial line: { i, text, start }
  const queue = [];

  node.port.onmessage = (e) => {
    if (paused) return; // nothing said during a pause reaches the transcript
    const msg = JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: b64(e.data), commit: false, sample_rate: 16000 });
    if (ws?.readyState === WebSocket.OPEN) ws.send(msg);
    else if (queue.push(msg) > 100) queue.shift(); // keep the last 10 s while (re)connecting
  };

  async function connect() {
    on.state('connecting');
    let token;
    try { ({ token } = await api.liveToken()); } catch (err) { return retry(err.message); }
    if (stopped) return;
    base = top + 1; // segment numbers restart with every session
    offset = clock();
    ws = new WebSocket(`${URL_BASE}?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=vad&diarize=true&token=${encodeURIComponent(token)}`);
    ws.onopen = () => { while (queue.length) ws.send(queue.shift()); };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      const i = base + (m.segment_index ?? 0);
      // Scribe sometimes moves to a new line without confirming the one before: keep that line as it was heard.
      if (pend && m.segment_index !== undefined && i > pend.i && pend.i > top) {
        on.segment({ i: pend.i, parts: [{ speaker: null, text: pend.text, start: pend.start }] });
        top = Math.max(top, pend.i);
      }
      if (m.message_type === 'session_started') { failures = 0; on.state('on'); }
      else if (m.message_type === 'partial_transcript') {
        on.partial(m.text ?? '');
        if (m.text?.trim() && m.segment_index !== undefined) pend = { i, text: m.text.trim(), start: pend?.i === i ? pend.start : Math.round(clock()) };
      } else if (m.message_type === 'committed_transcript' && m.text?.trim()) {
        top = Math.max(top, i);
        pend = null;
        on.partial('');
        on.segment({ i, parts: [{ speaker: null, text: m.text.trim(), start: Math.round(clock()) }] });
      } else if (m.message_type === 'diarized_transcript') {
        top = Math.max(top, i);
        if (pend?.i === i) pend = null;
        const parts = runs(m.words, letter, offset);
        if (parts.length) on.segment({ i, parts });
      } else if (/error/.test(m.message_type ?? '')) {
        console.warn('live transcription', m);
      }
    };
    ws.onclose = () => { if (!stopped) retry(t('The live connection closed.')); };
  }

  function retry(reason) {
    if (stopped) return;
    failures++;
    if (failures > 5) return on.state('off', reason);
    on.state('connecting', reason);
    setTimeout(() => { if (!stopped) connect(); }, Math.min(15000, 1000 * 2 ** failures));
  }

  connect();
  const stop = () => {
    stopped = true;
    node.port.onmessage = null;
    try { input.disconnect(node); } catch { /* already gone */ }
    ws?.close();
  };
  stop.pause = (v) => { paused = v; queue.length = 0; };
  return stop;
}
