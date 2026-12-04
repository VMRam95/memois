// AssemblyAI REST calls straight from the browser (the API answers CORS for any origin).
// Mirrors Sources/App/Services/AssemblyAIClient.swift and TranscriptionModel.swift.
const BASE = 'https://api.assemblyai.com/v2';

export const MODELS = {
  'universal-3-5-pro': { label: 'Universal-3.5 Pro (Best)', speech: ['universal-3-5-pro', 'universal-2'] },
  'universal-2': { label: 'Universal-2 (Cheaper, 99 languages)', speech: ['universal-2'] },
};
export const DEFAULT_MODEL = 'universal-3-5-pro';

async function call(path, key, init = {}) {
  const res = await fetch(BASE + path, { ...init, headers: { authorization: key, ...init.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(res.status === 401 ? 'AssemblyAI rejected the API key. Check it in Settings.' : body.error || `AssemblyAI error ${res.status}`);
    err.api = true;
    throw err;
  }
  return body;
}

export const upload = (blob, key) =>
  call('/upload', key, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob }).then((b) => b.upload_url);

export const submit = (audioUrl, key, model, speakerLabels) =>
  call('/transcript', key, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ audio_url: audioUrl, speaker_labels: speakerLabels, speech_models: (MODELS[model] ?? MODELS[DEFAULT_MODEL]).speech }),
  }).then((b) => b.id);

export const fetchTranscript = (id, key) => call('/transcript/' + id, key);
