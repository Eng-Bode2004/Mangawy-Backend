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
| | `POST /auth/refresh` | `{ refreshToken }` → new pair (rotates; reuse revokes the session) |
| | `POST /auth/logout` | signs out this device |
| | `POST /auth/verify-email`, `POST /auth/verify-email/resend` | `{ token }` from the email link |
| | `POST /auth/code/send` | `{ email, purpose: VERIFY_EMAIL\|PASSWORD_RESET }` (the app's `verifyEmail` / `resetPassword` also work): emails a 5-digit code. Always 202 |
| | `POST /auth/code/verify` | `{ email, code, purpose }` → `{ verified: true }`, or `{ token }` for `/auth/password/reset`. A code works once, 10 minutes, 5 tries |
| | `POST /auth/password/forgot`, `POST /auth/password/reset` | `{ email }`; `{ token, password }`: link works once, signs out everywhere |
| **Me** | `GET /me` | user, profile, preferences, roles, permissions |
| | `PATCH /me` | `{ username }` |
| | `DELETE /me` | `{ password? }`: soft delete, signs out everywhere |
| | `PATCH /me/profile` | displayName, avatarMediaId, bio, dateOfBirth, countryCode, profileVisibility, websiteUrl |
| | `PATCH /me/preferences` | language, timezone, theme, readingMode, readingDirection, autoNextChapter, preloadPages, notificationPreferences (merged) |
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
