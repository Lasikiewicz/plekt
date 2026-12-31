# Authentication & Security

Plekt is a private, self-hosted web app with no remote phone-home or external auth
dependencies. All access is controlled locally.

## Threat model & access tiers

| Tier | Authentication | Scope |
| --- | --- | --- |
| **Anonymous** | None | Static assets, `/api/ping`, `/api/setup/status`, `/api/auth/status`, one-time `/api/auth/claim`, `/api/calendar-feed.ics` (scoped by signed HMAC token) |
| **API key** | `X-Api-Key: <key>` or `Authorization: Bearer <key>` | Full programmatic access to read and write data; cannot initiate interactive OAuth flows |
| **Session cookie** | HttpOnly signed cookie (`SameSite=Lax`) | Full interactive access to the web dashboard and settings |

There are no public user accounts, registrations, or multi-tenant boundaries. A single
password protects the entire instance.

## The four credentials

| Credential | Purpose | Storage | Rotation |
| --- | --- | --- | --- |
| Admin username + password | Dashboard login (and multi-user management) | scrypt hash (64-byte output) in `data/config.json` (`ADMIN_USERNAME`/`ADMIN_PASSWORD` env override until credentials are managed in-app); non-admin user password hashes live in `data/users.json` | Settings → General → Account (or Settings → Users) |
| Session secret | Signs the `plembfin_session` cookie | `data/config.json` (`SESSION_SECRET` pins it) | Rotating it (credential change, revoke-all, env change + restart) invalidates every session at once |
| API key | Integrations/automation: `X-Api-Key` or `Authorization: Bearer` | 48-hex-char random string in `data/config.json` (`API_KEY` pins the admin key; each non-admin user gets their own generated key in `data/users/<name>/config.json`) | Set a new `API_KEY` and restart (admin) |
| Webhook secret | Authorizes `/api/webhook` (admin) or `/u/<name>/api/webhook` (per user) | Separate 48-hex-char key in `data/config.json` (`WEBHOOK_SECRET` pins the admin secret) or `data/users/<name>/config.json` | **Rotate secret** in any Emby/Jellyfin server's **Plugin & webhook** section on Settings → Media servers (`POST /api/auth/webhook-secret`). One secret serves every server of that user, so every card updates - independent of everything else |

First boot: if `ADMIN_PASSWORD` is unset and the instance has no prior in-app credentials,
media connection, watch history, or configured metadata key, it's treated as pristine and
**no password is generated at all**. The app shows a one-time **Claim
account** screen instead of sign-in; `POST /api/auth/claim` sets the administrator
username/password atomically (inside a SQLite immediate transaction guarding
`accountClaimed`, so two simultaneous claims can't both win) and behaves like
`POST /api/login` (issuing the session cookie and audit-logging `claim.success`).

Auto-generation (non-pristine installs without explicit credentials): if `ADMIN_PASSWORD`
is unset on a database that already has data, a secure 20-character password is generated
and printed to stdout/stderr once. All four credentials default to random secure values
persisted in `data/config.json` if not provided via environment variables.

When credentials are changed from Settings or all sessions are revoked,
`authManagedInApp: true` is written to `data/config.json`. Once that flag is present,
in-app changes win over the startup `ADMIN_USERNAME` and `ADMIN_PASSWORD` env vars. The
server logs a `[security]` notice if those env vars are set but inactive; remove
`authManagedInApp` from `data/config.json` to restore env-var control.

## Single-process multi-user sign-in & switching

All accounts share one login form (`POST /api/login`) and one Node process:

- **Install admin**: verified against `data/config.json` (`ADMIN_USERNAME` / `passwordHash`). Receives a session cookie with `role: "admin"` and `activeUser: "admin"`.
- **Delegated administrators**: verified against `data/users.json` like other users, but receive `role: "admin"` while keeping their own tenant as `activeUser`. Their account stays in `data/users/<name>/`; promotion and demotion revoke existing sessions.
- **Standard users**: verified against `data/users.json` (`passwordHash` + not `disabled`). Receives a session cookie with `role: "user"` and `activeUser: "<name>"`.
- **Unprefixed `/api/*` requests**: `server/server.js` inspects the session cookie's `activeUser` (`resolveSessionTenantContext`) and wraps `dispatch()` in `runWithUserContext(activeUser, ...)` so the browser SPA works at `/` for both the admin and any signed-in or switched-into user without changing frontend route paths.
- **Prefixed `/u/<name>/api/*` requests**: used by webhooks (`/u/<name>/api/webhook`) and API-key integrations. A non-admin user's session cookie is rejected with `403 FORBIDDEN` on another user's `/u/<other>/api/*` path; an admin session can reach any running tenant. A stopped tenant returns `503 INSTANCE_STOPPED` to an authenticated administrator and the same `404` as an unknown tenant to other callers.
- **Administrator user switching**: the account picker stays available to admin sessions while viewing another user's workspace. `POST /api/users/manage` with `{ action: "open", name }` changes `activeUser` while preserving the administrator's login identity, writes an audit entry in the target user's database, and returns `{ ok: true, path: "/setup" | "/" }` based on whether that user has completed or dismissed `/setup`.
- **Settings → General → Account**: when a non-admin user is signed in (`role: "user"`), or when the admin is viewing a non-admin user's workspace (`supervised: true`), the root-admin credential/revoke-all card is replaced by a self-service password form (`POST /api/users/password`) that requires the user's current password.
- **Signed-in users** (`role: "user"`): land on the Dashboard and never get the `/setup` wizard or its Finish Setup reminder (a direct `/setup` visit goes to `/`). Settings are reduced to Account, Media servers, External trackers, Netflix import and Changelog. `GET /api/auth/status` includes `needsOwnWebhook` (boolean only) to show webhook controls under Media servers when a user connects an Emby or Jellyfin server other than the administrator's. Details in [`settings.md`](settings.md).
- **Settings access**: a non-admin, including the admin while viewing a non-admin user's workspace, can edit that user's account password, appearance, media-server and personal connection settings, and webhook secret. The Users menu, shared provider keys, install settings, and maintenance sections stay unavailable in that workspace. The UI hides those sections and `POST /api/config` rejects non-admin changes outside the user's connection sections.
- **Add from server** (Settings → Users, install admin only): lists the people on the administrator's connected Emby and Jellyfin servers and the Plex users in their Tautulli. Ticking people creates Plekt users without a password (they can't sign in until the administrator sets one on their card) and links them, so their plays on the administrator's server go to them and their past history is imported. The list has one row per person: accounts whose names suggest the same Plekt username share a row with a tick per server, and ticked rows with the same Plekt username become one user. An existing user's card can also gain an Emby or Jellyfin link with **Link Emby** / **Link Jellyfin** (POST `users/:name/links` action `add`), which starts the same one-time history import (backup first) and is refused with `IMPORT_RUNNING` while one runs. When the user has their own connection to the same server, the request needs `replacePersonal: true` (else `409 PERSONAL_CONNECTION`): their history is backed up, their personal connection is disabled with credentials wiped, then the link is saved and imported (decision 70); a connection to another server is refused (`PERSONAL_OTHER_SERVER`). `users/setup-status` reports `personal: { emby, jellyfin }` per user so the card can warn and offer **Use link** on an overridden link. Each added user's card shows their links (with Unlink; Plex shows its state as a small coloured dot with plain text such as Signed in or Needs Link Plex again), history import status and a **Link Plex** sign-in that the person completes with their own Plex account. Routes: `server/src/routes/userSetup.js`; UI: `public/modules/user-setup-panel.js` and `user-setup-cards.js`.
- **Send history to their servers** (Settings → Users → a user's card → Options, install admin only): adds watches that are in the user's Plekt history but missing on that user's own servers. The window checks every connected server at the same time, shows what is missing, already watched or left out because the match is uncertain, says afterwards which titles were not marked because they are part watched there, and sends only after **Send watched to servers**. It is add only: the server fixes the mode, so nothing is removed, imported into Plekt or re-dated, and a second run adds nothing. It uses the same transfer as **Send watched to servers** in Sync tools, including the backup before the first write, and also covers Emby and Jellyfin accounts linked through the administrator. It is on the user's card because Open view hides Sync tools, and the signed-in user does not see it. A stopped or disabled user has to be started first. Route: `users/:name/send-history` in `server/src/routes/userSendHistory.js` (`GET`, and `POST` with `action` `preview`, `start` or `cancel`); a promoted administrator gets `403 INSTALL_ADMIN_ONLY`.
- The install admin can grant or remove delegated administrator access from **Settings → Users**. Delegated administrators can open any account, manage users, and access admin-only settings. Their own account data stays in its tenant folder; the install admin account remains protected.
- Silo household linking also requires the install administrator. The Silo monitoring key lists the household profiles. For each selected member, Plekt uses the administrator's own Full access key to create a Full access key for that member's Silo account, or the administrator pastes one. Plekt verifies it, encrypts it in that user's workspace and never logs or returns it. The administrator's link record keeps only the created key's Silo ID and label, so unlinking or removing the user can delete that key; pasted keys are never deleted. Playback recovery uses the administrator's monitoring key at runtime and filters events to the linked account, profile and selected libraries. See [Silo household setup](settings.md#silo-watch-sync).

## Sessions

- Stateless: the cookie value is `base64url(payload).hmacSHA256(payload,
  sessionSecret)` with `{ u, role, activeUser, iat, exp }` inside. Sessions expire after 7 days by default, or 90 days when **Remember me** is selected at login. Older cookies without `exp` retain their 7-day limit. Switching user preserves the original expiry.
- Cookie flags: `HttpOnly`, `SameSite=Lax`, `Secure` when `COOKIE_SECURE=true`,
  path `/`.
- Revocation: rotating `sessionSecret` (`POST /api/auth/sessions/revoke-all`) invalidates every cookie across the install and issues the admin caller a fresh cookie. Changing the administrator's username or password does the same. Both also store the time as `sessionsValidAfter` (below), so ended sessions stay ended after a restart with a fixed `SESSION_SECRET`. For an individual non-admin user, the admin can click **Sign out now** or **Disable sign-in** in **Settings → Users**, which updates `sessionsValidAfter` / `disabled` in `data/users.json` and immediately invalidates that user's existing cookies.
- Session verification reuses the prepared revocation query, but executes it on every verification so a logout in another process is still observed.
- Factory reset: `resetAdminAccount()` stores the reset time as `sessionsValidAfter` in the root
  `data/config.json`. `verifySession()` refuses every session issued at or before it, for the
  administrator and added users, so a fixed `SESSION_SECRET` cannot keep an old session alive.
  Installs where none of these happened have no such value and nobody is signed out.
- Creating or renaming an account and resetting its password also invalidate earlier
  cookies for that account name.

## Provider credentials

Media-server, Trakt and Simkl access/refresh tokens are encrypted with AES-256-GCM before they
enter SQLite. Plekt uses `PLEKT_CREDENTIAL_KEY` when provided (admin context only); otherwise it creates
`data/credential.key` for the admin and `data/users/<name>/credential.key` for each non-admin user.
The generated key is not included in database or application
backups, so a restore containing encrypted provider connections also needs the original
key. Passwords entered for Emby or Jellyfin are used only for the authorization request
and are never persisted.

Plex authentication uses ephemeral cryptographic keypairs generated during the
auth flow: the private key never leaves memory, and the public key is sent to
Plex.tv for token delivery.

Tokens are automatically refreshed by the background scheduler before they expire. If a
refresh fails, Plekt retries with exponential backoff and marks the connection as
`reauth_required` if the provider explicitly revokes access.

## CSRF protection

All state-changing routes (`POST`, `PUT`, `DELETE`, `PATCH`) enforce CSRF defense:

1. **Origin check**: when present, `Origin` must match the server's host and port.
   `Sec-Fetch-Site: cross-site` and `same-site` are rejected for mutations. Headerless
   server-to-server API and webhook callers remain supported. Interactive authorization
   routes additionally require proof of a same-origin browser request.
   Reverse proxies must preserve the public `Host`, including a non-default port;
   `X-Forwarded-Host` is not used for this comparison.
2. **SameSite=Lax**: session cookies are not sent on cross-site subrequests (images,
   fetch, XHR). Top-level cross-site navigations send cookies but only with `GET`, which
   cannot trigger mutations.

The three Plekt Companion routes (`/api/companion/watches`, `/api/companion/first-sync`, `/api/companion/status`) are
the only exception. They never read a cookie and accept only a Companion token, so there is no signed-in browser
for another site to misuse. The exact paths are listed in `server/src/utils/companion/paths.js`.

Interactive OAuth flows (Trakt device flow, Plex PIN flow) use short-lived flow tokens
tied to the administrator session that initiated them. Flows cannot be completed by
unauthenticated callers.

## Brute-force & rate limiting

Login and claim bodies are limited to 32 KiB; webhook bodies to 1 MiB, before parsing.
Other buffered API bodies retain their 15 MiB limit; streamed backup uploads use their own cap.

- `POST /api/login` is limited to **10 failed attempts per 15-minute window per IP**;
  successful logins do not consume the allowance. `POST /api/auth/claim` is limited to
  **10 attempts per 15-minute window per IP**. Exceeding either limit returns `429 Too Many Requests`.
- Webhook endpoints are limited to **60 requests per minute per IP**.
- Failed logins log a `login.failure` event with the client IP to `audit_log`.
- Successful logins log `login.success`.
- If `X-Forwarded-For` arrives while proxy trust is off, the server logs a warning once;
  requests otherwise share the proxy's IP for rate limiting. Set `TRUST_PROXY=1` only
  behind one trusted proxy and restrict direct access to Plekt.
- Rate-limit state is kept in memory with periodic cleanup of expired buckets. It does not
  survive server restarts.

## Request authentication

`requireAdmin(req, res)` (used by nearly every handler in `index.js`) accepts either:

1. a valid `plembfin_session` cookie, or
2. the active user's API key via `X-Api-Key` or `Authorization: Bearer` (query-parameter API keys
   are deliberately **not** accepted; non-admin API keys must be sent to `/u/<name>/api/*`)

and 401s otherwise. `resolveAdminPrincipal` is the no-response variant. Routes that manage
the whole install (`/api/users`, `/api/users/manage`, `/api/managed-profile-moves/*`, `/api/auth/credentials`,
`/api/auth/sessions/revoke-all`) additionally check that the caller's session `role` is `"admin"`.

The webhook endpoint authenticates separately with `verifyWebhookToken` - see
[webhooks.md](webhooks.md). Timing-safe comparison is used for every secret check.

The read-only `/api/calendar-feed.ics?token=…` endpoint is the exception to login/API-key
auth. Its token is an HMAC-SHA256 signature of the user's feed parameters, signed by the
server's `SESSION_SECRET` with an embedded issue timestamp and salt (`CALENDAR_FEED_SALT`).
The access logger redacts the `token` query parameter.

## API surface & route map

| Route | Handler | Notes |
| --- | --- | --- |
| `POST /api/login` | `handleLogin` | Rate-limited 10/15min per IP; signs in admin or any enabled user in `users.json`; audit-logged success/failure |
| `POST /api/logout` | `handleLogout` | Revokes that cookie in the install database and clears it; replay stays invalid after restart |
| `GET /api/auth/status` | `handleAuthStatus` | `{ authenticated, username, role, activeUser, supervised, webhookPath, mustChangePassword, claimRequired }` - never 401s |
| `POST /api/auth/claim` | `handleAuthClaim` | One-time pristine-install account claim; public route, rate-limited and origin-checked like login, with an artificial delay |
| `GET /api/auth/apikey` | `handleAuthApiKey` | Returns the active user's API key; fetched on demand by the UI. The install's own key goes only to the original administrator, not to a user given Make admin |
| `GET/POST /api/auth/webhook-secret` | `handleAuthWebhookSecret` | GET returns the active user's webhook secret, POST rotates it |
| `POST /api/auth/credentials` | `handleAuthCredentials` | Admin-only (in root context); requires current password; rotates session secret; re-issues cookie |
| `POST /api/auth/sessions/revoke-all` | `handleRevokeAllSessions` | The install administrator signs out every session on the install; any other user, including a promoted administrator on their own data, signs out only their own. The calling browser gets a new cookie. Companion tokens keep working |
| `GET/POST /api/companion-tokens`, `DELETE /api/companion-tokens/<id>` | `handleCompanionTokens` | Any signed-in user, for their own Plekt Companion browsers; the token is returned once, on creation |
| `/api/companion-review`, `/api/companion-review/{show,approve,dismiss,match}` | `handleCompanionReview` | Any signed-in user, for their own waiting items |
| `/api/companion/*` | `handleCompanion` | Companion token only; cookies are ignored. See [companion.md](companion.md) |
| `GET/POST /api/users` | `handleUsers` | Admin-only: list accounts with state/active flags (`GET`), or add a new non-admin user (`POST`) |
| `POST /api/users/password` | `handleUsersPassword` | Change password: any signed-in user can change their own (with `currentPassword`); admin can reset any non-admin user's password without their old one |
| `POST /api/users/manage` | `handleUsersManage` | Admin-only: `open` (switch active user), `start`, `stop`, `restart`, `sign-out`, `disable`, `enable`, `make-admin`, `remove-admin`, `check-rename`, `rename`, `remove` (two-step with optional `deleteData`) |

## Frontend flow

The frontend boots through `app.js` → `checkAuth()`:

- Calls `GET /api/auth/status`.
- If `{ claimRequired: true }`, the single-page app presents the **Claim
  account** screen (`renderClaimScreen()`) so the operator sets the admin credentials
  directly without needing terminal access.
- If `{ authenticated: false }`, the app presents the login form (`renderLogin()`).
- If `{ mustChangePassword: true }`, the user is forced to choose a new password before
  reaching any app views.
- The API key is never rendered into the initial HTML payload; it is fetched on demand for
  display/copy flows; it is not persisted to localStorage.

## Audit log

`writeAuditLog(action, { ip, detail })` records to the active user's `audit_log` table:
`login.success` / `login.failure`, `switch.user`, `users.password.changed`,
`credentials.updated`, `sessions.revoked`, `webhook-secret.rotated`, `media.deleted`,
`settings.saved`, `backup.restored`, `companion_token.created` / `.revoked` / `.refused`. Not exposed via the API - query SQLite directly (see
[sqlite-schema.md](sqlite-schema.md)).

## Hardening

- Passwords hashed with **scrypt** (N=16384, r=8, p=1, 32-byte salt, 64-byte derived key).
- Sessions use **HMAC-SHA256** with timing-safe comparison on verify.
- Secrets (`API_KEY`, `WEBHOOK_SECRET`, `SESSION_SECRET`, `PLEKT_CREDENTIAL_KEY`) use
  `crypto.randomBytes(24|32)`.
- New passwords go through one shared check (`validateNewPassword`): at least 8 characters and
  not only spaces. Claiming and changing your own password also cap it at 256 characters.
  Existing passwords keep working.
- Non-admin tenant isolation: tenant files live in `data/users/<name>/` with 0700/0600
  permissions; non-admin users cannot call administrative endpoints (`/api/users`,
  `/api/users/manage`, `/api/auth/credentials`, `/api/auth/sessions/revoke-all`, backup
  restore and upload).
- A non-admin user's session only authenticates inside that user's own context. Only the
  install's real API key keeps a request in the root context; any other `X-Api-Key` or
  Bearer value no longer skips session tenant routing (app audit, 5 November 2026).
- `/api/test-connection`, `/api/test-plex-notifications` and the Tautulli `test`, `preview`
  and `preview-start` actions send a saved server token or API key only to the saved server
  URL; testing a different URL needs the token typed in (400 `TOKEN_REQUIRED_FOR_NEW_URL`).
  `/api/test-plex-notifications` also runs the outbound URL guard before opening its WebSocket
  (app audit, 10 November 2026). The checks made while saving follow the same rule: a blank key is
  never filled in for a changed address.
- Path traversal guards on user names: validated against `/^[a-zA-Z0-9_-]{2,32}$/`,
  Windows reserved filenames (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`) forbidden,
  and case-insensitive duplicate prevention.
- Security response headers set on every response:
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'`
