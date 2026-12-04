# Session & Security

Every control below defaults to the safe answer. Where a value is unset or unparseable, the app denies rather than permits.

## Sessions

Sessions live in signed cookies under `app/modules/auth/session/`:

| File                                          | Cookie            | Purpose                                                                              |
| --------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `app/modules/auth/session/cookie.ts`          | `sessions`        | the multi-session list backing `/accounts`                                           |
| `app/modules/auth/session/session.ts`         | none              | pure list operations (add, remove, cap, most-recent, lookup)                         |
| `app/modules/auth/session/last-used-login.ts` | `last-used-login` | remembers the last sign-in method used (`passkey`, `email`, `idp:<id>`)              |
| `app/modules/auth/session/reauth-intent.ts`   | `reauth-intent`   | short-lived (10 min) intent for a re-auth round trip                                 |
| `app/modules/auth/session/idp-autostart.ts`   | `idp-autostart`   | one-shot (10 min) marker so Back from an IdP does not auto-start it again            |
| `app/modules/auth/session/passkey-hint.ts`    | `passkey-hint`    | loginName of the last account signed in (7 days); lets `/login` arm a passkey prompt |

All of these cookies are signed with `SESSION_SECRET` (HMAC-SHA256). `app/server/infra/env.server.ts` requires it to be at least 32 characters and refuses to boot otherwise:

```
SESSION_SECRET must be at least 32 characters (HMAC-SHA256 key)
```

The session _state_ itself (who is signed in, which factors are satisfied) is held by the identity provider. The cookie carries the session handles, not the credentials.

Every one of these cookies is scoped to `Path=/id` (`APP_BASENAME` in `app/resources/shared/app-basename.ts`), so the browser sends them only to this app and not to other apps on the same host. The `sessions` cookie was the exception until it moved from `Path=/` to `Path=/id`. A browser that still held the old root cookie would send both, and the parser would read whichever came first. For one release, `legacyRootSessionsClearMiddleware` in `cookie.ts`, mounted on `*` in `app/server.ts`, appends `sessions=; Path=/; Max-Age=0` to every response that sets the `sessions` cookie, so the old cookie is expired the first time the user signs in, switches account or signs out. The cookie's `maxAge` is 24 hours, so a root cookie that is never cleared expires on its own a day after the deploy. Remove the middleware, its mount and its spec after 2027-01-31.

Account recovery runs without a session and keeps its state in two cookies of its own, defined in `app/resources/recovery/recovery-ticket.server.ts` and scoped to `/id/recover`. They are not HMAC-signed: each value is sealed with AES-256-GCM under a key derived from `SESSION_SECRET` (HKDF), and padded to a fixed length so no one can tell a real ticket from a filler. See [Account Recovery](./account-recovery.md).

| Cookie              | Purpose                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `recovery_ticket`   | request ticket (1 hour): seals the `userId` and `codeId` behind a typed code, bound to a hash of the address             |
| `recovery_ceremony` | ceremony ticket (10 min): seals `{ userId, passkeyId }` so the WebAuthn verify step cannot be pointed at another account |

## CSRF

`app/server/csrf.ts` wraps `remix-utils/csrf/server` with a `csrf` cookie scoped to `path: /id` (so it cannot collide with the legacy app on a different prefix), `httpOnly`, `sameSite: lax`, `secure` in production, signed with `SESSION_SECRET`.

- Loaders call `loaderCsrf(request)` to get a token plus any `Set-Cookie` header.
- Actions call `assertCsrf(request, formData)`, which rejects a bad token with a 403. Only `CSRFError` is converted; anything else is rethrown, so an infrastructure failure is never masked as a CSRF rejection.

## Rate Limiting

`app/server/middleware/rate-limit.ts` defines one limiter per sensitive endpoint (login password, signup and account recovery, password reset, MFA verify, MFA enrol, LDAP, WebAuthn verify, accounts, and verification-email send), all mounted on `*` in `app/server.ts`. They are mounted on the catch-all rather than on path prefixes because Hono matches paths case-sensitively while React Router does not; each middleware self-guards on a lowercased, normalized pathname instead.

The store is pluggable (`app/server/middleware/rate-limit-store.ts`), but only one adapter is wired:

- **In use**: `InMemoryRateLimitStore`, a per-process Map. Counters are **per replica**, so the deployment must run `replicas: 1` (or sticky sessions).
- **Not wired**: `RedisRateLimitStore` and `selectRateLimitStore`, which would pick it when `RATE_LIMIT_REDIS_URL` is a valid `redis://` / `rediss://` URL, exist and are unit-tested, but nothing in the app calls them. `RateLimiter.check` is synchronous and the Redis adapter is async, so setting `RATE_LIMIT_REDIS_URL` today changes nothing.

## Secure Headers and CSP

`app/server/edge/secure-headers.ts` (re-exported by `app/server/middleware/secure-headers.ts`) builds the CSP and installs Hono's `secureHeaders`. A per-request nonce is generated there and threaded into the load context in `app/server.ts` so `<Scripts nonce>` and the SSR stream can use it. No `unsafe-inline` in production.

`FRAME_ANCESTORS` drives clickjacking protection, and it drives CSP and the legacy header **in lock-step**:

| `FRAME_ANCESTORS`                          | `frame-ancestors` | `X-Frame-Options`              |
| ------------------------------------------ | ----------------- | ------------------------------ |
| unset / empty / `*` / `none` / unparseable | `'none'`          | `DENY`                         |
| an explicit origin allowlist               | those origins     | omitted (CSP is authoritative) |

A bare `*` is rejected outright: a wildcard `frame-ancestors` defeats the protection entirely. The default is `'none'`: the auth UI is not embeddable unless an environment explicitly opts in.

## Analytics on auth pages

Rybbit (`https://app.rybbit.io/api/script.js`) is the only third-party analytics script. It is unversioned, so SRI cannot pin it, and it carries the CSP nonce, so it runs with full `'strict-dynamic'` trust. To keep it away from password, OTP and passkey fields, `RouteGatedRybbitAnalytics` in `app/modules/analytics/rybbit.tsx` renders it only on the allowlist in `app/modules/analytics/analytics-routes.ts`:

- `/id/signed-in`
- `/id/logout/success`
- `/id/verify/success`

Every other route ships no analytics script. That covers all login, signup, password, setup, recover, reauth, device and SSO screens, and `/signup/success`, which runs a passkey sign-in ceremony. An allowlisted page whose URL carries `loginName` or `email` (for example `/verify/success?loginName=…`) also ships none, because Rybbit records the query string with every pageview and event.

The tag is `async` so React 19 also loads it when one of these pages is reached by a client-side navigation. The page's own mount effects can run before the script has loaded, so `trackAuthEvent`, `identifyUser` and `clearIdentifiedUser` wait for the tag's `load` event when `window.rybbit` is not there yet.

A browser that has loaded the script keeps it in memory if it then navigates client-side to another page (for example from `/logout/success` back to `/login`); only a full page load removes it. The tag's `data-skip-patterns` stops the script from sending pageviews or events for any page outside the allowlist, but the code itself still runs there.

No email or login name goes to Rybbit from this app's code. `/signed-in` calls `identifyUser(userId)` with the opaque user id only, and `RybbitUserTraits` no longer accepts an `email` trait. The server-side `trackServerEvent` (signup) sends the user id and a channel, nothing else. `/signed-in` and `/verify/success` show the email as page text, so Rybbit session replay, copy tracking and button-click tracking must stay off in the Rybbit site settings.

MaxMind `device.js` on the signup screens is separate and intentional; see [Fraud Signals](#fraud-signals).

## Trusted Forwarding

`x-zitadel-forward-host` decides where the service-user token is sent, so an external caller controlling it is an SSRF. The header is honoured **only** when its value appears in `ZITADEL_TRUSTED_FORWARD_HOSTS`, a fail-closed, comma-separated allowlist parsed in `app/server/infra/env.server.ts` and enforced in `app/server/composition.ts` before the value ever reaches the Zitadel transport. Unset means no forward host is trusted.

## Post-Logout Redirects

`app/resources/session/session-logout.service.ts` validates the post-logout target against `POST_LOGOUT_ALLOWLIST`. A relative path is accepted; an absolute URL is followed only if its origin is on the allowlist. Anything else falls back to the in-app logout success screen. Unset allowlist means no external redirect is possible.

## Fraud Signals

`app/modules/fraud/maxmind-tracker.tsx` loads MaxMind's `device.js` on the signup screens and mirrors the resulting minFraud device-tracking token so it can travel with the signup. It is gated on `MAXMIND_ACCOUNT_ID`; with the variable unset the tracker is a true no-op: no script loaded, no token captured.

Two signals reach the fraud service, both as **Zitadel session metadata** on the new user's session. auth-provider-zitadel allowlists these exact keys and copies them to the milo Session:

| Session metadata key     | milo Session annotation                   | Value                                                                                                                                                            |
| ------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxmind/tracking-token` | `iam.miloapis.com/maxmind-tracking-token` | The MaxMind device-tracking token from the browser.                                                                                                              |
| `recaptcha/score`        | `iam.miloapis.com/recaptcha-score`        | The reCAPTCHA v3 score Google returned for a valid token (`"0.9"`); `"0"` for an invalid token; absent when reCAPTCHA is unconfigured or Google was unreachable. |

The keys are constants in `app/resources/signup/signup.service.ts` (`MAXMIND_TRACKING_TOKEN_METADATA_KEY`, `RECAPTCHA_SCORE_METADATA_KEY`); renaming either silently drops it downstream. The score is always one this server verified (`recaptchaMetadataScore` in `app/server/infra/recaptcha.server.ts`), never a value from the browser. Session metadata can only be set at `CreateSession`, so each flow carries the signals to the point where the session is created:

- **Google / GitHub** (`/signup` and `/login` IdP buttons). The button mints a token at submit (actions `signup_idp`, `login_idp`) and the start action scores it with `recaptchaObserve`. That is **observe-only**: the IdP branch is not gated, the actions are not score-enforced, and a missing token, a low score or a Google outage never changes the redirect. The score is bound to the one Zitadel IdP intent the click started (`app/resources/sso/signed-recaptcha-score.ts`). Zitadel uses the intent id as the OAuth `state` on the authUrl and appends it to the success URL as `id`, so the start action reads it off the authUrl and sets an httpOnly cookie `idp-recaptcha-<intent id>` holding the score, its issue time and the intent id, signed with `SESSION_SECRET` and good for 30 minutes. The callback only trusts the cookie named for its own `id` whose signed intent id matches, so a score earned on one sign-up cannot be replayed on another. When reCAPTCHA is configured, a new account (auto-create) gets `"0"` when that cookie is missing, mis-signed, bound to another intent or expired, which includes starts from a page that runs no reCAPTCHA (`/sso`). `unavailable`, which leaves the key out, is bound by a button click Google gave no score for, and by domain discovery's auto-redirect to an org's only IdP: the server starts that one itself, with no button to score, and a real first-time user must not read as a bot. A sign-in or link (including auto-link) of an existing account carries only a score that verifies, and writes it as `recaptcha/login-score`, not `recaptcha/score`. The fraud service reads `recaptcha/score` from the user's newest session that has it, so a later login written there would replace the sign-up's score; auth-provider-zitadel does not copy the login key. Failures are logged as `idp_recaptcha_score`. The tracking token rides the success URL and is written on auto-create, sign-in and link.
- **Email / passkey** (`/signup`, `/signup/method`). The identifier POST verifies the score (action `signup`) but the session is only created on the link click or code entry. After `register` succeeds, the token and score are stored as Zitadel **user** metadata (`signup/maxmind-tracking-token`, `signup/recaptcha-score`). `completeEmailLinkSignup` reads them back after the code is proven and writes them into the session as `maxmind/tracking-token` and `recaptcha/score`. Neither travels in the emailed link. A failed write or read is logged (`signup_signals_stored`, `signup_signals_loaded`) and never fails sign-up or sign-in. An address that already has an account gets nothing written.

This is **Datum-specific**. Fraud screening happens downstream, against the provisioned User resource (see [User Provisioning](./user-provisioning.md)); an external deployment would drop this module or swap in its own signal.

## Error Scrubbing

`app/server/sentry-scrub.ts` is the egress boundary. It is an **allowlist**: a fresh Sentry event is constructed from only the fields known to be safe, and everything else is dropped. No provider or proto type, no login name or identifier, no token, cookie, or request body leaves the process. A denylist would silently leak whatever field the SDK adds next.

Nothing is lost operationally: the raw provider detail stays in the server log keyed by `traceId` (set in `app/server/middleware/request-context.ts`, logged via `app/server/observability.ts`). The `traceId` tag survives scrubbing, so an on-call engineer can pivot from a neutral Sentry event to the full server log line.
