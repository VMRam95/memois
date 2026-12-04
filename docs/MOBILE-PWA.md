# Notes (Memois team PWA)

Status (2026-12-04): version 2.0.0 (branch `feat/pwa-team-sync`, PR #1) deployed at
https://notes.internal.themindfactory.es; https://memois.internal.themindfactory.es serves the same app and moves
devices to the new host once their recordings upload. Daily backup and cleanup since 2026-12-04 (see below); one-off
copy of 1.2.0: `~/backups/memois-pre-2.0-20261204-2208` on `tmf-internal`. Tested end to end in headless Chromium (phone 390×844, desktop 1440×900) with stubbed TMF login,
ElevenLabs and Cortex: `node tests/pwa-e2e.mjs` (needs `npm i --no-save playwright`) and
`node --test server/server.test.mjs`. On the box, checked for real: ElevenLabs realtime session with a single-use
token, Cortex turns with both note models, SSE through Caddy, read-only agent tokens, login and logout. Not yet tested
on a physical iPhone or Android device.

## What it is

The TMF app to record meetings from a phone or a computer, transcribe them with speakers, and get the
summary, key points, decisions and tasks. Everything is shared by the team; colleagues can follow a meeting
live, and agents can read it with a personal read-only token.

| File | Role |
|---|---|
| `web/index.html`, `web/styles.css`, `web/fonts/` | Shell in the TMF Matrix look (`tmf-matrix` tokens and the `lab/matrix-kit` concept: floating glass sidebar, crumbs, hero, iOS tab capsule). The icon sprite (`#icons`, own art from `tmf/artifacts/notes-icons`) is inline so `.acc` pieces take CSS |
| `web/app.js` | Routing (`#/`, `#/r/<id>`, `#/live/<id>`, `#/agents`, `#/news`, `#/help`, `#/settings`), recorder, outbox, team list with finder, live minutes, notifications, tours |
| `web/living.js` | WebGL living field (port of Matrix `LivingField`) for the ambient backdrop and the hero; pauses off screen, in hidden tabs and with reduced motion |
| `web/orb.js`, `web/player.js`, `web/live.js`, `web/pcm-worklet.js` | Record orb, audio player, live transcription stream (16 kHz PCM to ElevenLabs Scribe v3 Realtime) |
| `web/api.js`, `web/db.js`, `web/sw.js` | API client (401 → TMF login), IndexedDB outbox, versioned shell cache and push |
| `server/server.mjs` | Team API, Node 24 standard library only |

## How it works

- **Login:** Caddy gates the static files with the TMF session. The API validates the `tmfint_access_token`
  cookie against the internal Supabase, or an agent `Bearer nt_…` token (read-only).
- **Recording:** mic on a phone; on a computer, **Microphone + computer sound** mixes `getDisplayMedia` audio
  with the mic. While recording, the browser streams to Scribe v3 Realtime with a single-use token
  (`POST api/live/token`) and posts segments to `api/recordings/<id>/live`. "Yo soy NOMBRE" names the speaker.
- **Upload and transcript:** on stop the audio uploads (`PUT …/audio`); the server transcribes it with
  ElevenLabs Scribe v3 (TMF's own ElevenLabs key) and then asks Cortex (same runner as Matrix) for the notes. Offline, the
  recording waits in the outbox.
- **Live:** teammates get a notice and follow it at `#/live/<id>` (live minutes: transcript, speakers,
  Cortex notes refreshed every `LIVE_NOTES_MS`) over SSE.
- **Language:** Spanish by default, English in Settings (saved per device in `localStorage 'notes.lang'`;
  changing it reloads). `web/i18n.js` holds the Spanish texts keyed by the English ones; `t()` / `tn()` in the
  code, `translateStatic` for `index.html`, `tErr` for server errors. `tests/i18n.test.mjs` fails on a missing
  translation. `changelog.json` keeps each release in `es` and `en`. The server keeps English notices and
  sends `person`/`name` with live ones so each app words them in its language.
- **Computer layout:** one screen, no page scroll (≥900×600): the list and the detail scroll inside, the home
  band holds the greeting and the week's figures, and the notes show the summary with key points, decisions
  and tasks folded to a count and their first line (open on phones).
- **List:** grouped by day, newest first, 20 per page, with who recorded. Finder: text (names, transcripts,
  notes), person, date (today, 7 days, 30 days) and status filters, remembered on the device.
- **Notifications:** bell with SSE (`api/notifications/events`), plus system notifications when enabled.
  Opening the bell marks nothing: each notice has a ✓, and "Mark all as read" clears the rest
  (`seen.json` keeps `{ at, ids }` per person, so it is the same on every device).
  Release notices: `node server.mjs announce <version> "<title>" "<body>"` queues a file in
  `DATA_DIR/inbox/`; the running server drains it every 2 s and notifies everyone.

## API

| Method and path | Who | Does |
|---|---|---|
| `GET api/me`, `PUT api/me/prefs` | any / user | `{ email, agent, notesEnabled, prefs }`; prefs `{ live, transcript, release }` mute those notices everywhere |
| `GET api/recordings`, `GET api/recordings/<id>` | any | list (newest first, with `text` for search) / one with transcript and notes |
| `PUT` / `GET api/recordings/<id>/audio` | owner / any | upload (metadata in `x-memois-meta`, max 1 GB) / the audio |
| `POST api/recordings/<id>/live` | owner | live segments and partial line |
| `GET api/recordings/<id>/events`, `GET api/live`, `GET api/live/events` | any | SSE for one recording / live list and stream |
| `POST api/recordings/<id>/transcribe`, `…/notes` | any | retry transcript / Cortex notes |
| `PATCH` / `DELETE api/recordings/<id>` | owner | rename / delete |
| `GET api/notifications`, `POST …/seen`, `GET …/events` | any | bell items `{ seenAt, readIds, items }` / mark read: body `{ id }` for one, `{}` for all / SSE |
| `GET`, `POST`, `DELETE api/tokens[/<id>]` | user (not agents) | personal read-only agent tokens (shown once) |

Data: `DATA_DIR/recordings/<id>.json`, `DATA_DIR/audio/<id>`, `notifications.json`, `tokens.json`, `inbox/`.

## Configuration

Required: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `ELEVENLABS_API_KEY` (the key belongs to TMF's ElevenLabs account). Notes: `CORTEX_RUNNER_TOKEN`
(`CORTEX_URL` defaults to `http://cortex-runner:3056`, so the container joins the `tmf-matrix_default`
network), `NOTES_MODEL`/`NOTES_EFFORT`, `LIVE_NOTES_MODEL`/`LIVE_NOTES_EFFORT`, `LIVE_NOTES_MS`. Others:
`APP_URL`, `AUTH_APP_URL`, `AUTH_COOKIE_NAME`, `AUTH_COOKIE_DOMAIN`, `DATA_DIR`, `PORT` (3019).

## Deployment (TMF internal box, `tmf-internal`)

| Piece | Where |
|---|---|
| Static files | `/srv/www/memois` ← `rsync -a --delete web/ tmf-internal:/srv/www/memois/` |
| API code | `/srv/memois-api/server.mjs` ← `scp server/server.mjs`, then `docker restart memois-api-internal` |
| API container | `~/apps/memois-deploy/docker-compose.yml` (`node:24-alpine`, no build, `127.0.0.1:3019`) |
| Secrets | `~/apps/memois-deploy/.env` (600); recreate the container after editing it |
| Data | `~/apps/memois-deploy/data` (owner 1000, 700). Backed up daily, see below |
| Backup and cleanup | `ops/notes_maintenance.py` → `~/.local/lib/notes-maintenance/`, run by `/etc/cron.d/notes-maintenance` (03:10 as `tmf`; backup age for Grafana every 5 min as root) |
| Caddy | `/etc/caddy/sites/memois-internal.caddy`, one block for `notes.internal` and `memois.internal`: `api/*` → 3019, public `sw.js`/manifest/icons, rest behind login (redirect back to `{host}`) |

Before restarting the API, warn the team: a live recording keeps its local copy and uploads after the
restart, but the live view drops for a moment. On start the API resumes every transcription in `processing`
and transcribes any recording left in `uploaded` with audio (Notes 1.x kept uploads there until someone pressed
Transcribe; 2.0 inherited six of them on 04/12/2026). Releasing a web change: bump `VERSION` in `sw.js` and
`app.js`, add an entry to `changelog.json`, list any new file in `SHELL` in `sw.js`.

## Backup and cleanup

`ops/notes_maintenance.py` (standard library plus rsync; test: `python3 -m unittest ops/test_notes_maintenance.py`):

- **Snapshot:** every night copies the data folder and `.env` (600) to `~/backups/notes/snapshots/<YYYYmmdd-HHMM>/`
  with `rsync --link-dest`, so audio that did not change is stored once. It only keeps a snapshot once every recording
  on disk is in it with the same audio size; it skips the run if free space is under twice the data size.
- **Retention:** the last 14 snapshots, plus the newest of each of the last 8 weeks and 12 months.
- **Cleanup:** interrupted uploads (`audio/*.part`) and temp files (`*.tmp`) older than a day, release notices left
  in `inbox/` for more than 7 days. Recordings and audio are never deleted; audio without a recording is only listed.
- **Status:** `~/backups/notes/last.json` (`ok`, snapshot, recordings, cleaned, `orphanAudio`, `error`) and one JSON
  line per run in `~/backups/notes/maintenance.log`.
- **Alerts (Telegram, TMF-ALERTING group, through Grafana on `tmf-internal`, group `internal-tools` in `tmf-monitor`):**
  `[INTERNAL] Notes backup stale` when the newest snapshot is older than 26 h or its metric disappears, and
  `[INTERNAL] Notes API caida` when `memois-api-internal` is gone for 2 minutes. Every 5 minutes root runs
  `notes_maintenance.py --metrics` to write `tmf_notes_backup_newest_snapshot_timestamp_seconds` into the node-exporter
  textfile volume (`/var/lib/docker/volumes/tmf-monitor_container-meta-data/_data/notes_backup.prom`).
- **Restore:** warn the team, `docker stop memois-api-internal`, move the current `data` aside, then
  `rsync -a ~/backups/notes/snapshots/<snapshot>/data/ ~/apps/memois-deploy/data/` (and `env` → `.env` if needed),
  `docker start memois-api-internal`, and check the list in the app.
- The copies live on the same box. An off-box copy is still pending.

## Known limits

- Phones record only their own microphone. On a Mac, Chrome shares a tab's sound; whole-screen sound needs
  macOS 14.2 or later.
- iOS may pause the microphone when the phone locks or another app takes the foreground.
- System notifications fire while the app is open; Web Push with the app closed needs VAPID keys.
- The list filters the recordings already loaded on the device (the whole team history today); a server-side
  query is the upgrade path if it grows to thousands.
