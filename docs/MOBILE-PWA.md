# Memois web (team PWA)

Status (2026-12-04): version 1.2.0 on branch `feat/pwa-team-sync` (on top of `feat/mobile-pwa`), deployed at
https://memois.internal.themindfactory.es behind the TMF login. Tested end to end in headless Chromium
(phone 390×844 and desktop 1280×800) with stubbed TMF login, AssemblyAI and ElevenLabs; the server was also checked against the real ElevenLabs API. Not yet tested on a
physical iPhone or Android device.

## What it is

An installable web app for TMF to record and transcribe meetings from a phone or a computer. Recordings and
transcripts are shared by the whole team, grouped by the person who recorded them.

| File | Role |
|---|---|
| `web/index.html`, `web/styles.css`, `web/fonts/` | Shell in the TMF Matrix look (tokens from `tmf-matrix` `src/app/tokens.css` and the `lab/matrix-kit` concept; DM Sans and IBM Plex Mono served locally, OFL), recorder and source dialogs |
| `web/app.js` | Routing (`#/`, `#/r/<id>`, `#/news`, `#/help`, `#/settings`), recorder, upload outbox, team list, transcription, share, notifications, tour |
| `web/api.js` | Client for the team server (`api/…`); on 401 it sends the user to the TMF login |
| `web/db.js` | IndexedDB outbox: `recordings`, `audio`, `chunks` (1 s chunks while recording, sealed on stop) |
| `web/sw.js` | Versioned app-shell cache (never `api/`), update flow, `push` and `notificationclick` |
| `server/server.mjs` | Team API, Node 24 standard library only. Test: `node --test server/server.test.mjs` |

## How it works

- **Login:** Caddy gates the static files with the TMF session (`auth-internal /api/auth/profile`). The API
  validates the same `tmfint_access_token` cookie against the internal Supabase (`/auth/v1/user`) to know who is
  calling, and answers 401 JSON with `loginUrl`.
- **Recording:** a phone records its microphone. On a computer, **Microphone + computer sound** asks the browser
  to share a tab or screen with audio (`getDisplayMedia`) and mixes it with the microphone in an `AudioContext`.
  Phones cannot capture other apps' sound from a browser.
- **Upload:** when a recording stops it goes to the server (`PUT api/recordings/<id>/audio`). The local copy is
  deleted only after the server has it; offline it waits as "Waiting to upload" and retries when back online.
- **Team view:** everyone sees every recording, grouped by owner ("You" first). Only the owner renames or
  deletes; anyone can transcribe or share.
- **Transcription:** the user picks the model in Settings: AssemblyAI Universal (`ASSEMBLYAI_API_KEY`) or ElevenLabs
  Scribe v3, falling back to v2 (`ELEVENLABS_API_KEY`). Only services with a key on the server are offered
  (`GET api/me` lists them). The server sends the audio with the team key and stores the transcript, so it finishes
  even if the app closes. In-flight jobs resume on restart.
- **Share:** sends the audio file and a `.txt` with the transcript (plus the text) through the share sheet. Where
  files cannot be shared, it downloads both and copies the text.

## API

| Method and path | Who | Does |
|---|---|---|
| `GET api/me` | any TMF user | `{ email, models, defaultModel }` |
| `GET api/recordings` | any | all recordings, newest first, with `text` for search (no utterances) |
| `GET api/recordings/<id>` | any | one recording with the full transcript |
| `PUT api/recordings/<id>/audio` | owner | upload; metadata in `x-memois-meta` (URI-encoded JSON). Max 1 GB |
| `GET api/recordings/<id>/audio` | any | the audio file |
| `POST api/recordings/<id>/transcribe` | any | `{ model, speakerLabels }`, 202 and status `processing` |
| `PATCH` / `DELETE api/recordings/<id>` | owner | rename / delete |

Data: `DATA_DIR/recordings/<id>.json` and `DATA_DIR/audio/<id>`.

## Deployment (TMF internal box, `tmf-internal`)

| Piece | Where |
|---|---|
| Static files | `/srv/www/memois` ← `rsync -a --delete web/ tmf-internal:/srv/www/memois/` |
| API code | `/srv/memois-api/server.mjs` ← `scp server/server.mjs` then `docker restart memois-api-internal` |
| API container | `~/apps/memois-deploy/docker-compose.yml` (`node:24-alpine`, no build, `127.0.0.1:3019`) |
| Secrets | `~/apps/memois-deploy/.env` (600): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY`, … (recreate the container after editing it) |
| Data | `~/apps/memois-deploy/data` (owner 1000, 700). Back it up before deleting anything |
| Caddy | `/etc/caddy/sites/memois-internal.caddy`: `api/*` → 3019, public `sw.js`/manifest/icons, rest behind login with `header_up -Origin` |

Releasing a web change: bump `VERSION` in `sw.js` and `app.js`, add an entry at the top of `changelog.json`,
and list any new file in `SHELL` in `sw.js`.

## Known limits

- Phones record only their own microphone. On a Mac, Chrome shares a tab's sound; whole-screen sound needs
  macOS 14.2 or later.
- iOS may pause the microphone when the phone locks or another app takes the foreground.
- Notifications are local (they fire while the page is alive). Web Push with the app closed needs VAPID keys
  and a subscription endpoint in the server; the SW already handles `{title, body, url}` push payloads.
- The team list and transcripts need a connection; offline you can only record.
- Not synced with Memois for Mac.
