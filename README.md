# Mangawy Backend

Bun + Express 5 + MongoDB (Mongoose). Modules live in `Modules/`; the first one is
**Identity** (`Modules/Identity_Services`): accounts, sign-in, sessions, 2FA,
profiles, preferences, roles and permissions.

```bash
bun install
cp .env.example .env     # then fill in secrets
bun run dev              # http://localhost:4000/api/v1  (needs MongoDB at MONGODB_URI)
bun test                 # starts its own in-memory MongoDB, no setup needed
bun run typecheck
```

Email: put your mailbox's SMTP settings in `.env` (see `.env.example`), then
`bun run mail:test you@example.com` sends a test email. Without SMTP settings,
emails (with their codes) are printed in the server console.

First admin: sign up normally, then restart with `BOOTSTRAP_ADMIN_EMAIL=<that email>`.

## Layout

```
app.ts                      start-up: connect, indexes, seed roles, listen
server.ts                   Express app (helmet, CORS, JSON, routes, errors)
config/env.ts               settings from the environment
common/                     enums, AppError, crypto (Argon2id, AES-GCM), error middleware
infrastructure/database     MongoDB connection
infrastructure/email        Mailer (console in dev, memory in tests)
Modules/Identity_Services/
  Models/       users (with its roles array), auth_identities, user_profiles, user_sessions,
                user_security, user_preferences, roles, permissions, role_permissions
  Services/     auth, sessions, twoFactor, account, admin, rbac, oauth, tokens
  Middleware/   authenticate, authorize, validate, rateLimit
  Validators/   Zod request schemas
  Controllers/  HTTP handlers
  Routes/       URL → middleware → controller
tests/          end-to-end API tests
```

Streaming modules (see **Streaming** below): `Modules/Anime_Services` (catalogue),
`Media_Services` (storage, ffmpeg packaging, signed playback URLs),
`Content_Access_Services` (providers, agreements, licenses, access rules, playback
engine), `Progress_Services`, `Subscription_Services`, `Integrations_Services` (AniList),
`Audit_Services`; wired together in `Modules/streaming.ts`.

Collections and fields follow the Identity data model (snake_case, UUID `_id`, the
same unique indexes). JSON responses are camelCase. Two MongoDB-specific choices:

- **user_roles lives inside the user** as `users.roles: [{ role_id, assigned_by,
  assigned_at, expires_at }]`. One user can hold several roles, such as USER (anime
  otaku) and MERCHANT (shop owner), and a user's roles are read with the user.
- **`email` is `unique` + `sparse`**. It is optional: some Google / Apple sign-ups
  share no verified email. Sparse skips documents *without* the field, so a missing
  email is left out of the document, never stored as `null`. `username` is
  `required` + `unique`; sparse would change nothing on a required field.

## Endpoints (`/api/v1`)

| | Method & path | Notes |
| --- | --- | --- |
| **Auth** | `POST /auth/register` | `{ username, email, password, displayName?, accountType: USER\|MERCHANT, language? }` → tokens + `me`. Sends a verification email. |
| | `POST /auth/login` | `{ email, password, deviceName? }` → tokens, or `{ twoFactorRequired, challengeToken }` |
| | `POST /auth/login/2fa` | `{ challengeToken, code }`: authenticator code or recovery code |
| | `POST /auth/oauth/google`, `/auth/oauth/apple` | `{ idToken, accountType?, language? }`. Creates the account on first use (201) |
| | `POST /auth/refresh` | `{ refreshToken }` → new pair (rotates; the replaced token gets the same answer for one more minute, later reuse revokes the session) |
| | `POST /auth/logout` | signs out this device |
| | `POST /auth/verify-email`, `POST /auth/verify-email/resend` | `{ token }` from the email link |
| | `POST /auth/code/send` | `{ email, purpose: VERIFY_EMAIL\|PASSWORD_RESET }` (the app's `verifyEmail` / `resetPassword` also work): emails a 5-digit code. Always 202 |
| | `POST /auth/code/verify` | `{ email, code, purpose }` → `{ verified: true }`, or `{ token }` for `/auth/password/reset`. A code works once, 10 minutes, 5 tries |
| | `POST /auth/password/forgot`, `POST /auth/password/reset` | `{ email }`; `{ token, password }`: link works once, signs out everywhere |
| **Admin sign-in** | `POST /admin/auth/login` | `{ email, password }` → `{ step: EMAIL_CODE, challengeToken, firstTimeSetup, emailHint }` and emails a 5-digit code. First time for an `ADMIN_EMAILS` address: the password typed becomes the admin password once the code is confirmed |
| | `POST /admin/auth/verify-code` | `{ challengeToken, code }` → `{ step: TOTP, challengeToken }` if 2FA is on, else `{ step: DONE, accessToken, refreshToken, me }` |
| | `POST /admin/auth/verify-2fa` | `{ challengeToken, code }`: authenticator or recovery code → `DONE` |
| | `POST /admin/auth/resend` | `{ challengeToken }`: new code (60 s cooldown) |
| **Me** | `GET /me` | user, profile, preferences, roles, permissions |
| | `PATCH /me` | `{ username }` |
| | `DELETE /me` | `{ password? }`: soft delete, signs out everywhere |
| | `PATCH /me/profile` | displayName, avatarMediaId, bio, dateOfBirth, countryCode, profileVisibility, websiteUrl |
| | `PATCH /me/preferences` | language, timezone, theme, readingMode, readingDirection, autoNextChapter, preloadPages, notificationPreferences (merged), tourSeen (`fan` or `shop`, added to `toursSeen`) |
| | `GET /me/sessions`, `DELETE /me/sessions`, `DELETE /me/sessions/:id` | devices; sign out all others / one |
| | `GET /me/security`, `POST /me/security/password` | 2FA state, lockout; change (or first-time set) password |
| | `POST /me/security/2fa/totp/setup` → `/enable` → `/disable`, `/recovery-codes` | authenticator app + 10 one-time recovery codes |
| | `GET /me/identities`, `POST /me/identities/:provider`, `DELETE /me/identities/:id` | linked Google / Apple / email logins (at least one stays) |
| **Public** | `GET /users/:username` | public profile (404 when private or not active) |
| **Admin** | `GET /admin/users?status&role&search&page&limit`, `GET /admin/users/:id` | `users:read` |
| | `PATCH /admin/users/:id/status` | `users:update_status`; `{ status: ACTIVE\|SUSPENDED\|BANNED }`. Suspend/ban signs out |
| | `POST /admin/users/:id/sessions/revoke` | `sessions:revoke_any` |
| | `POST /admin/users/:id/roles`, `DELETE /admin/users/:id/roles/:role` | `roles:assign`; `{ role, expiresAt? }` |
| | `GET/POST /admin/roles`, `PATCH/DELETE /admin/roles/:id`, `GET /admin/permissions` | `roles:read` / `roles:manage` |

Errors: `{ "error": { "code", "message", "field"?, "details"? } }`. Codes include
`VALIDATION_FAILED` 400, `UNAUTHENTICATED` / `INVALID_CREDENTIALS` / `INVALID_TOKEN` 401,
`FORBIDDEN` / `ACCOUNT_DISABLED` 403, `NOT_FOUND` 404, `CONFLICT` 409, `ACCOUNT_LOCKED` 423,
`RATE_LIMITED` 429.

### Admin dashboard API

Every `/admin/*` route (except `/admin/auth`) needs an **admin-dashboard session** (from `/admin/auth`, 12 hours, not extended) and the `admin:access` permission; app sessions get `403 ADMIN_SESSION_REQUIRED`. Besides users/roles above: `GET /admin/stats/overview` (totals, DAU/WAU/MAU, signups per day, roles), `GET /admin/system/health`, `GET /admin/audit?action=&page=`, `GET /admin/users/:id/sessions`. Every dashboard action is written to `admin_audit_logs`.

Local testing: `bun run dev:memory` runs the API on a throwaway in-memory database and prints emailed codes in the console instead of sending them.

## Roles

| Role | Permissions |
| --- | --- |
| USER | (none: everything a normal account does is about its own data) |
| MERCHANT | `shops:create` |
| MODERATOR | `users:read`, `users:update_status`, `sessions:revoke_any`, `shops:review`, `content:moderate` |
| ADMIN | everything |

Only admins can act on admins and moderators; Mangawy always keeps at least one admin.
Built-in roles can't be renamed or deleted. Protect routes in other modules with
`authenticate` then `authorize('shops:review')` (exported from `Modules/Identity_Services`).

## Security notes

- Passwords: Argon2id (Bun built-in). Refresh tokens and recovery codes: stored as SHA-256 only.
- TOTP secrets: AES-256-GCM with `ENCRYPTION_KEY`.
- Access tokens: 15-minute HS256 JWTs. Every request also checks the session is still
  active, so sign-out, password changes and bans apply at once.
- Five wrong passwords (or 2FA codes) lock the account for 15 minutes; sign-in and email
  endpoints are rate-limited (in memory; move to Redis when running more than one server).
- Google / Apple ID tokens are checked against the providers' published keys; an
  existing account is linked only when the provider says the email is verified.

## Streaming

Mangawy streams only video it has the rights to: files **Mangawy hosts** (adapter
`MANGAWY_STORAGE`) or a **licensed partner's origin** (`LICENSED_ORIGIN`). A provider
can be enabled only with a recorded, verified, current, commercial distribution
agreement that includes STREAMING; a viewer gets a stream only when, at that moment:

1. the episode has an access rule (episode rule overrides title rule): `FREE`,
   `PREMIUM` (entitled subscription at or above the plan tier), `PURCHASE`/`RESTRICTED`
   (needs a grant). No rule → refused;
2. the provider has an **active license** for the title, for STREAMING, in date, whose
   territories include the viewer's country (from `GEO_COUNTRY_HEADER`) or `WW`;
3. the provider's agreement still covers it.

Every authorization is a `streaming_sessions` row (who, which license, rule, grant or
subscription, country) and an audit entry (`playback.authorized` / `playback.denied`).

**Playback URLs.** Mangawy-hosted files are served at
`/api/v1/playback/<token>/<file>`. The token is HMAC-signed (key derived from
`JWT_SECRET`), scoped to one package folder (or one file), expires (≤ 6 h and never past
the license end), and every request also checks the session is still active, so ending a
session, revoking a license or cancelling a subscription stops playback within seconds
(410). Licensed origins get HMAC query signing (`expires` + `token =
HMAC-SHA256(secret, "<path>:<expires>")`) with the secret read from the env var the
provider names. Any origin may load signed media (CORS `*`; the URL is the credential).

**Reliability.** Each provider call goes through a concurrency limit → circuit breaker
(5 failures, 30 s) → retries with backoff (transient errors only) → timeout with
cancellation. Errors are classified (`TIMEOUT`, `UNAVAILABLE`, `NOT_FOUND`, `EXPIRED`,
`UNAUTHORIZED`, `INVALID_ASSET`, `RATE_LIMITED`, `CIRCUIT_OPEN`, `MISCONFIGURED`,
`UNSAFE_URL`, …), logged as JSON lines and to `application_errors` (30 days), and
counted in `/admin/streaming/metrics`. A failing source falls back to the next one.
Partner URLs go through an SSRF guard (HTTPS, host allow-list, no private IPs, no
redirects, size cap) and web pages (embed/player HTML) are rejected as sources.

### Endpoints

| | Method & path | Notes |
| --- | --- | --- |
| **Catalogue** (public) | `GET /catalog/anime?q=&genre=&format=&status=&season=&year=&sort=popular\|score\|newest\|title&page=&limit=&lang=ar` | search (titles and translations) |
| | `GET /catalog/genres`, `/catalog/anime/:id`, `/catalog/anime/:id/seasons`, `/catalog/anime/:id/episodes?seasonId=&lang=` | episodes say `hasVideo` and audio languages |
| **Stream** (signed in) | `GET /stream/episodes/:episodeId/sources` | access decision + ranked sources (no URLs) + unavailable reasons |
| | `POST /stream/sessions` `{ episodeId, assetId?, audioLanguage? }` | → 201 playback info: source URL, alternatives, subtitles, qualities, audio, skip intro/outro, next/previous, resume. Errors: 402 `SUBSCRIPTION_REQUIRED`, 451 `TERRITORY_RESTRICTED` / `LICENSE_UNAVAILABLE`, 403 (no rule), 503 `STREAM_UNAVAILABLE` |
| | `GET /stream/sessions/:id`, `POST …/refresh`, `GET …/subtitles`, `GET …/qualities`, `POST …/fallback {reason}`, `POST …/end` | refresh re-checks access, license and country |
| **Progress** (signed in) | `PUT /progress/episodes/:id {positionSeconds, durationSeconds, clientUpdatedAt?}`, `POST …/complete`, `GET /progress/episodes/:id`, `GET /progress/anime/:id`, `GET /progress/continue` | stale updates ignored; ≥ 90 % or past the outro = watched |
| **Admin** (`streaming:manage`, `licenses:manage`, `catalog:manage`) | `/admin/streaming/providers` (CRUD, `PUT :id/agreement`, `:id/enable`, `:id/disable`, `:id/health-check`), `/failures`, `/metrics`, `/licenses` (+ `:id/revoke`), `/licensing/anime/:id`, `/episodes/:id/assets`, `/assets` (licensed-origin references), `/assets/:id/verify`, `/episodes/:id/subtitles`, `/rules`, `/grants`, `/mappings`, `/plans`, `/subscriptions` | every change is audited |
| | `/admin/catalog/anime` (CRUD), `/anime/:id/seasons`, `/seasons/:id/episodes`, `/episodes/:id` (skip markers, translations), `/integrations`, `/anilist/search`, `/anilist/browse`, `POST /anilist/import {anilistId}` | AniList = metadata only; imports start unpublished |

### Adding real episodes

```bash
# 1. In the dashboard (Streaming): record the provider's agreement, enable it,
#    add a license for the title, publish the title. (Or the admin API above.)
# 2. Package a video file Mangawy has the rights to into Mangawy storage:
bun run ingest -- --episode <episodeId> --provider <providerId> --file ./ep01.mkv \
    --protocols HLS,DASH,MP4 --audio ja,ar --sub ar=./ep01.ar.srt --sub en=./ep01.en.vtt --default-sub ar
# 3. Add an access rule (FREE / PREMIUM …) for the title: POST /admin/streaming/rules
```

Packaging makes a 360p + 720p ladder (fMP4 HLS with one audio rendition per language,
DASH, progressive MP4). Subtitles: WebVTT or SRT (converted); ASS is refused.

### Try it locally

`bun run dev:demo` starts the API on an in-memory database and packages **Mangawy Test
Signal**: three 40-second episodes of original test video (colour bars, two audio
languages, Arabic and English subtitles; episode 3 is premium). Run the website with
`npm run dev` in `Mangawy Website` (it proxies `/api` to `localhost:4000`) and open
`/app/stream`. Local viewers count as Egypt (`GEO_DEFAULT_COUNTRY` defaults to `EG` in
demo mode only).

### Catalogue sync and bulk uploads

Mangawy builds the catalogue itself and you supply the video files.

- **Catalogue (AniList).** Background jobs import titles with their descriptions, titles
  (romaji, English, native, synonyms), poster, banner, genres, studios, dates, score, a
  season record and one record per expected episode (with episode titles when AniList
  has them). Titles already linked to AniList or MyAnimeList are updated, not duplicated.
  - Schedule (`SYNC_SCHEDULE`):
    - **airing**: every hour, covering new episodes and newly released titles.
    - **trending**, **current season** and **upcoming**: daily.
    - **metadata refresh**: every 6 hours.
    - **full crawl**: weekly. It walks AniList by year, month and format, because AniList
      stops paging after 5,000 results per query, and resumes from its checkpoint after a
      restart.
  - Each run is listed in the dashboard, and failed runs retry with back-off.
- **Episodes.** An episode exists without a video. It is playable only once a video was
  uploaded, processed and published (`MISSING_VIDEO → PROCESSING → READY`). Specials, OVAs,
  ONAs and movies are separate titles on AniList and are imported as such.
- **Uploads** (dashboard → *Import & Upload*, or `/admin/import/uploads`):
  - **Sending the files.** Drop files or whole folders. Files go up in resumable
    chunks, each checked with SHA-256. Dropping the same file again resumes it.
  - **From a link.** On the *Anime* page the server can fetch an episode's file itself:
    *From MEGA* (`POST /admin/import/episodes/:id/mega {url}`) or *Upload MP4*
    (`POST /admin/import/episodes/:id/mp4 {url}`, a direct link to an MP4/M4V/MOV file).
    Both then go through the steps below. An interrupted MP4 download continues where it
    stopped if the site supports byte ranges. Sending another MP4 link while one is still
    downloading replaces it. The link itself is never returned or logged.
  - **Matching.**
    - Each file is matched to a title, season and episode from its name and folders,
      e.g. `[Group] Title - 05 [1080p].mkv`, `Title S02E05.mkv`,
      `Title/Season 2/05.mkv`, `Title OVA 2.mkv`.
    - Uncertain matches wait in *Review* for you to choose the episode.
    - The same file uploaded twice (same SHA-256) is marked DUPLICATE.
    - An episode that already has a video is replaced only when you confirm.
  - **Processing.**
    - The file is checked (ffprobe: duration, resolution, codecs, audio and subtitle
      tracks).
    - A thumbnail is made.
    - The video is packaged to HLS (360/720/1080p up to the source height, plus MP4).
    - Subtitle files with the same name (`05.ar.srt`) and text tracks inside an MKV are
      converted to WebVTT.
    - The episode is published.
  - **Playback.** Uploads stream from the **Mangawy Uploads** provider, which stays
    inactive until an admin confirms once (`POST /admin/import/rights`) that Mangawy holds
    the streaming rights to what it uploads, and for which countries.
  - **Cleanup.** Temporary files are deleted after processing, and abandoned uploads
    expire after `UPLOAD_STALE_HOURS`.
- Jobs live in MongoDB (`background_jobs`): leases, heartbeats, retries with back-off,
  per-type concurrency, cancel and retry from the dashboard. Several API instances can
  share the queue.

Locally: `bun run dev:memory` (add `--sync` for the schedule), then the dashboard with
the `mangawy-admin-local-api` launch configuration.

### Deployment checklist

- **ffmpeg** on the server (ingest and uploads) and a **persistent volume** at `MEDIA_ROOT`
  big enough for the packaged video plus the uploads in progress (`MEDIA_ROOT/_uploads`).
- A proxy in front of the API that allows request bodies of `UPLOAD_CHUNK_BYTES` (8 MB by
  default) on `/api/v1/admin/import/uploads/*`.
- `PUBLIC_API_URL` = the public API origin; other websites' origins in `CORS_ORIGINS` (the deployed Mangawy website and admin are always allowed).
- A CDN/proxy that sets the viewer's country in `GEO_COUNTRY_HEADER`, and no way to
  reach the API around it (otherwise the header can be forged).
- One env var per licensed-origin signing secret.
- Rate limits and caches are in memory: one API instance, or move them to Redis.
- Object storage (S3/R2) for media needs presigning credentials and is not wired yet:
  public CDN buckets work; private ones return `MISCONFIGURED`.

## Community groups

`Modules/Community_Services`, under `/api/v1/community` (every route needs a sign-in):

- **Public** groups are listed in `/discover` and anyone can join. **Private** groups answer 404 to everyone
  outside them, pictures included; people get in with the invite code, and an admin of the group can replace it.
- Messages are numbered per group (`seq`). Someone who joins a private group sees what is sent after they joined;
  if a private group is made public, its earlier messages stay with the people who were there.
- `GET /community/events` is the live stream (server-sent events). It is held in memory, so it is right for
  **one** API server; running several needs a shared bus in `Services/hub.ts`.
- Pictures (here and in shops) go to the media bucket. If the bucket refuses one or loses it, the picture is kept in
  MongoDB (`image_blobs`) and the reason is logged as `[pictures] storage failed`: look for that line if it repeats.
- Closing an account leaves its groups; deleting it for good (admin) also erases what it wrote and sent there.

## Arena

`Modules/Arena_Services`, under `/api/v1/arena` (every route needs a sign-in). XP is written only by the server:

- **Watching**: an episode or film counts once, when it was finished and enough time really passed. Watch history
  from before the Arena is counted once when the server starts.
- **Trivia** (`Services/questions.ts` makes the questions, `Services/trivia.ts` runs the rounds): eight kinds of
  questions from the published catalogue. The server holds the answers and the clock, and never sends the subject
  when it is the answer. Trivia stays closed until the catalogue can fill a round.
  - `CLASSIC`: 5 questions, own topic and level. Three helps, once each (50:50, more time, another question).
  - `DAILY`: 7 questions, the same for everyone that day (`trivia_days`), one try, no helps.
  - `SURVIVAL`: until the third mistake, harder as it goes.
- **Duels**: two people, the same questions, two days to play. One duel a day with the same person gives XP.
- **Quests, season event and badges** are worked out from those records. Days and weeks follow Cairo time. Each
  player gets three daily quests, picked from the date and their id, and may swap one a day; three of the six
  weekly quests change every week. Collecting a whole list pays a bonus.
- `GET /arena/leaderboard` lists real accounts only; banned people and those who chose to hide are left out.
  `GET /arena/groups` ranks Community groups by their ten best members; private groups show only to their members.

Amounts and daily limits: `XP` and `DAILY` in `Services/xp.ts`. Manga gives no XP yet.

## Manga

Admins add each manga by hand in the Admin Dashboard (cover, details, number of chapters) and upload one PDF per
chapter. The admin's browser cuts the PDF into page pictures and sends them one by one, so the server does no PDF
work and an interrupted upload goes on where it stopped. Pages are stored with the other media (Thalmet Storage when it
is set up). A chapter shows to readers once all its pages have arrived.

- Anyone: `GET /manga` (search, genre, sort, pages), `/manga/genres`, `/manga/:id`.
- Signed in: `GET /manga/reading` (history), `/manga/:id/reading`, `/manga/chapters/:id` (its pages and where the
  reader stopped), `PUT /manga/chapters/:id/reading` with `{ page }`; the last page finishes the chapter.
- Admins: `/admin/manga…`, see `Modules/Manga_Services/Routes/index.ts`.

## App updates

Admins (`app:release`) upload the Android app's APK in the dashboard's **App updates** page and publish it as optional or
forced. `Modules/App_Services` keeps the file in 2 MB parts with the other media and reads the version, build number and
signing certificate from the APK itself. A file phones could not install (another app, a debug or unsigned build, an
APK for some phones only, a build number that is not higher, another signing key) is refused and deleted.

- App: `GET /app/update?build=<installed build>&sdk=<Android API level>` → `{ update: null }` or `{ update: { version, build,
  forced, sizeBytes, notes, notesAr, url } }`. It is forced when any update the phone has not installed yet is forced.
- Anyone: `GET /app/download` always gives the newest APK. Downloads take `Range`, so a phone can go on where it stopped.
- Admins: `/admin/app-releases…`, see `Modules/App_Services/Routes/index.ts`.
