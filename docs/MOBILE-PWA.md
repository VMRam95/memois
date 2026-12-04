# Memois web (mobile PWA)

Status (2026-12-04): first version on branch `feat/mobile-pwa`, folder `web/`. Tested in headless Chromium
(phone 390 px with an Android profile, 320 px, 768 px and 1440 px) against a real AssemblyAI call. Not yet
tested on a physical iPhone or Android device, and not deployed.

## What it is

A static, installable web app for recording and transcribing meetings from a phone. It has no build step,
no framework and no backend.

| File | Role |
|---|---|
| `index.html`, `styles.css` | Shell, dark theme tokens from the Mac app |
| `app.js` | Routing (`#/`, `#/r/<id>`, `#/news`, `#/help`, `#/settings`), recorder, transcription, notifications, tour |
| `db.js` | IndexedDB: `recordings`, `audio`, `chunks` (1 s chunks while recording, sealed into one Blob on stop) |
| `aai.js` | AssemblyAI REST (`/upload`, `/transcript`), same models as `TranscriptionModel.swift` |
| `sw.js` | Versioned app-shell cache, update flow, `push` and `notificationclick` handlers |
| `manifest.webmanifest`, `icons/` | Install metadata (any, maskable, apple-touch) |
| `changelog.json` | "What's new" panel; newest entry first |

Features: install prompt (Android/Chromium) and Add to Home Screen steps (iOS), microphone recording with
level meter, silence warning and screen wake lock, crash recovery of unfinished recordings, transcription
with speakers, search over names and transcripts, save audio and share transcript, local notifications
when a transcript is ready or a recording stops by itself, "What's new" with an unread dot, guides,
first-run tour (replayable), offline use, and an "Update" banner when a new version is deployed.

## Data and privacy

- Recordings, audio and transcripts live only in the browser's IndexedDB on that device. There is no
  sync with the Mac app or between devices.
- Each user enters their own AssemblyAI API key in Settings (stored in `localStorage`, like the Mac app
  stores it in UserDefaults). The browser calls `api.assemblyai.com` directly; AssemblyAI answers CORS `*`.
- The service worker caches only the public shell, never API responses.

## Deploying

Serve the `web/` folder as static files over HTTPS. Paths are relative, so it works at the root or under a
sub-path; a dedicated host such as `memois.internal.themindfactory.es` is the simplest option.

- HTTPS is mandatory (microphone, service worker, `crypto.randomUUID`).
- `Content-Type: application/manifest+json` for `.webmanifest`.
- `Cache-Control: no-cache` for `sw.js` and `index.html`; other files may be cached (the SW versions them).
- Do not block `microphone` or `screen-wake-lock` with `Permissions-Policy`.
- The CSP is a `<meta>` in `index.html` (`connect-src 'self' https://api.assemblyai.com`). A CSP header
  added by the proxy must allow the same.
- If a login (forward auth) sits in front, it must not answer `sw.js`, `manifest.webmanifest` or `icons/*`
  with an HTML login page, or installation fails. The SW serves the shell from cache, so after the first
  visit the app opens offline even if the session expired. If the SSO must gate every launch, switch
  navigations in `sw.js` to network-first.

Releasing a change: bump `VERSION` in `sw.js` and `app.js`, add an entry at the top of `changelog.json`,
and list any new file in the `SHELL` array of `sw.js`.

## Pending (owned by the infrastructure/login work)

- Hosting on the TMF internal VPS and the TMF login.
- Web Push with the app closed: needs a backend with VAPID keys and a subscription endpoint. The SW already
  shows `{title, body, url}` payloads from `push` events; the page would then call
  `registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` and send the
  subscription to that backend. Today notifications are local and only fire while the page is alive.
- Server-side AssemblyAI key (instead of one key per user) would need a small proxy.

## Known limits

- The phone records only its own microphone, not system audio from other apps.
- iOS may pause the microphone when the phone locks or another app takes the foreground.
- Notifications on iPhone need iOS 16.4+ and the app installed on the Home Screen.
- WebM recordings from Chrome have no duration header, so the audio player may not show the total length;
  Memois shows the measured duration instead.

## Testing

```bash
python3 -m http.server 8787 --bind 127.0.0.1 --directory web &
npm i --no-save playwright
BASE_URL=http://127.0.0.1:8787/ node tests/pwa-e2e.mjs                       # AssemblyAI mocked
SPEECH_WAV=speech.wav AAI_KEY=... BASE_URL=http://127.0.0.1:8787/ node tests/pwa-e2e.mjs  # real call
```

The script covers tour, empty state, service worker, installability, settings, recording, transcription,
search, news, help, offline, a bad API key, crash recovery, the update banner, 320 px overflow and the
desktop split. Screenshots go to `artifacts/mobile-pwa/`.
