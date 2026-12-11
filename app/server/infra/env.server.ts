import { parseCustomRequestHeaders } from '@/shared/custom-request-headers';
import {
  DEFAULT_SESSION_IDLE_LIFETIME_SECONDS,
  DEFAULT_SESSION_MAX_LIFETIME_SECONDS,
} from '@/shared/session-lifetimes';
import { z } from 'zod';

const schema = z
  .object({
    SESSION_SECRET: z
      .string()
      .min(32, 'SESSION_SECRET must be at least 32 characters (HMAC-SHA256 key)'),
    ZITADEL_SERVICE_USER_TOKEN: z.string().optional(),
    ZITADEL_API_URL: z.url().optional(),
    // Trusted origin (scheme + host, e.g. https://auth.datum.net or http://localhost:3000)
    // for verification-email links. MUST be sourced from config, NOT the request Host
    // header — the Host header is client-controllable and was used to build the
    // verification link, letting an attacker phish a victim's real verification code to
    // an attacker-controlled host. Required in production (AUTH_PROVIDER=zitadel) below.
    PUBLIC_ORIGIN: z.url().optional(),
    // Provider selector. Anything other than 'fake' resolves to the Zitadel adapter
    // (matches select.server / providerForRequest), so the Zitadel env requirements
    // below apply whenever this is unset or 'zitadel' — never for 'fake'.
    AUTH_PROVIDER: z.string().optional(),
    // Opt-in for prod-mode fake-provider runs (a11y audit, perf, load, scripts/e2e-fast.sh).
    // AUTH_PROVIDER=fake under NODE_ENV=production serves seeded test accounts with known
    // passwords, so the superRefine below refuses it unless this is exactly 'true'. A stray
    // AUTH_PROVIDER=fake in a deployed Secret then fails boot instead of going live.
    ALLOW_FAKE_PROVIDER_IN_PRODUCTION: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    // Comma-separated list of trusted values for x-zitadel-forward-host.
    // Unset (default) = reject ALL forward-host overrides (fail-closed).
    ZITADEL_TRUSTED_FORWARD_HOSTS: z.string().optional(),
    // Extra headers injected on EVERY outbound Zitadel API request (applied as a Connect
    // interceptor in providers/zitadel/transport.ts). Format: comma-separated `Key:Value`
    // pairs, e.g. `x-zitadel-public-host:auth.datum.net,x-zitadel-public-proto:https`.
    // Use when auth-ui reaches Zitadel via an internal address but Zitadel must mint
    // public-facing URLs (OIDC issuer, SAML metadata/ACS, redirect-URI checks). Unset =
    // no extra headers. (Renamed from the fork's `CUSTOM_REQUEST_HEADERS` — Zitadel-only,
    // so it now carries the ZITADEL_ prefix like the other transport vars.)
    // A value may contain ':' (only the first one separates the name) but not ','. A malformed
    // entry fails boot here instead of being dropped from every request at runtime. The issue
    // message carries a count, never the entry text: a header value can be a credential.
    ZITADEL_CUSTOM_REQUEST_HEADERS: z
      .string()
      .optional()
      .superRefine((raw, ctx) => {
        const { malformed } = parseCustomRequestHeaders(raw);
        if (malformed.length === 0) return;
        ctx.addIssue({
          code: 'custom',
          message:
            `ZITADEL_CUSTOM_REQUEST_HEADERS has ${malformed.length} malformed ` +
            `entr${malformed.length === 1 ? 'y' : 'ies'}: use comma-separated Name:Value pairs`,
        });
      }),
    // Optional ops pin for the org-first / default-org fallback (resolveOrg). When set, a login
    // without an explicit `?organization=` (or OIDC org-id scope) uses THIS org id instead of
    // calling the provider's getDefaultOrg. Unset (default) ⇒ resolveOrg falls back to the
    // provider's instance Default Organization. No default value.
    ZITADEL_DEFAULT_ORG_ID: z.string().optional(),
    // Fallback destination after a standalone login (e.g. when no ?redirect param
    // is present). Optional — unset in dev/test; the route supplies its own default.
    DEFAULT_APP_URL: z.url().optional(),
    // Comma-separated list of allowed absolute origins for the OIDC RP-initiated logout
    // post_logout_redirect parameter (e.g. http://localhost:3001,https://portal.example.com).
    // Optional — unset means only same-origin relative paths are permitted (fail-closed).
    POST_LOGOUT_ALLOWLIST: z.string().optional(),
    // Observability: Sentry error monitoring + tracing.
    // Both vars are OPTIONAL — unset means Sentry is disabled at boot (true no-op).
    // SENTRY_DSN must be a valid https DSN when set; an invalid value fails fast at startup.
    SENTRY_DSN: z
      .string()
      .url()
      .refine((u) => u.startsWith('https://'), {
        message: 'SENTRY_DSN must be an https:// URL',
      })
      .optional(),
    // Fraction of requests to sample for performance tracing (0.0–1.0 string).
    // Defaults to '0.1' (10%) when Sentry is enabled but this var is not set.
    SENTRY_TRACES_SAMPLE_RATE: z
      .string()
      .optional()
      .transform((v) => (v !== undefined ? parseFloat(v) : 0.1))
      .pipe(z.number().min(0).max(1)),
    // Rybbit analytics site id. OPTIONAL — unset means analytics is a true no-op
    // everywhere. Active in EVERY environment (dev, staging, preview, production) once set —
    // no environment gating in the root loader (see resolveRybbitSiteId in
    // app/modules/analytics/rybbit.tsx).
    RYBBIT_SITE_ID: z.string().optional(),
    // Rybbit `data-tag` cohort-segmentation attribute (e.g. "production"/"staging"/"preview").
    // Optional — unset means the script tag omits data-tag.
    RYBBIT_TAG: z.string().optional(),
    // Rybbit server-side tracking API key (POST /api/track), used ONLY for signup moments
    // that never render an auth-ui page (e.g. an IdP signup completing mid-OIDC-ceremony,
    // which redirects the browser straight to the relying party — see
    // app/modules/analytics/rybbit.server.ts). Optional: unauthenticated track calls still
    // work, just without bot/domain-spoofing protection.
    RYBBIT_API_KEY: z.string().optional(),
    // MaxMind minFraud device-fingerprinting account id. Optional in EVERY environment
    // (staging may want fraud detection too). Unset ⇒ the signup MaxMind tracker is a
    // true no-op (no device.js loaded, no token captured). Exposed to the client only
    // via the signup loaders (no window.ENV machinery in this app).
    MAXMIND_ACCOUNT_ID: z.string().optional(),
    // Whether email delivery is wired in THIS environment. Email is sent via our BE/infra
    // (not Zitadel SMTP), so this is an explicit switch, not auto-detected. Unset => OFF
    // (fail-safe): magic-link + password-reset stay hidden so we never offer a dead-end flow.
    AUTH_EMAIL_DELIVERY_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === 'true' || v === '1'),
    // Whether email VERIFICATION is required before a signup can complete. Distinct from
    // AUTH_EMAIL_DELIVERY_ENABLED (which says whether mail can be sent at all): an environment
    // can have delivery wired and still skip verification.
    //
    // FAIL-CLOSED: unset => ON. Requiring proof of address ownership is the SAFE state, and the
    // unsafe direction is not a mere nuisance — with verification off, registerWithPassword
    // passes emailVerified:true, so a missing env var silently mints accounts on addresses
    // nobody proved they own. Only an explicit 'false'/'0' skips verification (resolved in the
    // final .transform() below).
    // Deployments that genuinely skip it (no-delivery staging) must opt out in writing — see
    // AUTH_EMAIL_VERIFICATION_REQUIRED in .env.example.
    //
    // NOTE: this REVERSES the legacy default (a raw process.env read in app/server/env.ts that
    // treated unset as off). Any environment relying on unset must now set
    // AUTH_EMAIL_VERIFICATION_REQUIRED=false explicitly.
    // Phase B: deleted entirely after the B4 production flip, along with every
    // `requireVerification: false` branch it keeps alive.
    AUTH_EMAIL_VERIFICATION_REQUIRED: z.string().optional(),
    // Base URL of the zitadel-provider authn-webhook that creates verification Email
    // resources. Unset disables delivery: signup still succeeds and the user recovers
    // via resend, which is the same posture as resendIfSquatted.
    VERIFICATION_MAIL_URL: z.url().optional(),
    // Paths to the client cert + key + CA files for mTLS to that endpoint — a mounted Secret
    // volume, matching every other cert consumer in infra (cloud-portal, fraud, compute-system),
    // not PEM content in the env value itself. Read fresh per-request from these paths in
    // verification-mail.server.ts (never cached at boot) so a rotated Secret takes effect without
    // a pod restart — env sourced via secretKeyRef is set once at pod creation and would otherwise
    // let the short-lived cert expire in place.
    VERIFICATION_MAIL_CLIENT_CERT_FILE: z.string().optional(),
    VERIFICATION_MAIL_CLIENT_KEY_FILE: z.string().optional(),
    VERIFICATION_MAIL_CA_CERT_FILE: z.string().optional(),
    // Phase C self-serve recovery (/recover). Fail-safe OFF: only 'true'/'1' enables it; while
    // off the routes 404 from loader and action and every entry-point link is hidden. Merging is
    // not activating.
    AUTH_ACCOUNT_RECOVERY_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === 'true' || v === '1'),
    // zitadel-provider authn-webhook endpoint that mails a passkey registration code (same host
    // as VERIFICATION_MAIL_URL, path /v1/email/recovery). Shares the VERIFICATION_MAIL_* mTLS
    // files. Unset => recovery requests are silently suppressed, the same posture as verification.
    RECOVERY_MAIL_URL: z.url().optional(),
    // Operational kill switch for the usernameless discovery entry points (the /login
    // loader's identity-challenge arm and the /login/passkey-discover action). Default ON
    // — unset keeps the feature live; ONLY the explicit strings 'false'/'0' disable it.
    // Inverse polarity from the fail-safe-off flags above on purpose: this exists so an
    // incident can be mitigated by config instead of a revert deploy, not to gate rollout.
    AUTH_PASSKEY_DISCOVERY_ENABLED: z
      .string()
      .optional()
      .transform((v) => v !== 'false' && v !== '0'),
    // Whether identity-provider UNLINK is permitted in this environment. Defaults to false
    // (fail-closed): only the exact string 'true' enables it. Was an unvalidated raw
    // process.env read in sso.service.ts.
    ALLOW_IDP_UNLINK: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    // Whether to AUTO-LINK an external IdP identity into an existing same-email account on the
    // LOGIN/REGISTER flow (no explicit link ceremony). Defaults to false (fail-closed): a
    // same-email collision becomes a hard `account-exists` error and the owner must link the IdP
    // from the signed-in /sso screen instead. Only the exact string 'true' re-enables the legacy
    // path (auto-link when the IdP email is verified + the account is passwordless; otherwise
    // link-needs-auth). Mirrors the ALLOW_IDP_UNLINK coercion.
    ALLOW_IDP_AUTO_LINK: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    // Whether the EXPLICIT SSO link ceremony may attach a FRESH external identity regardless of
    // its email address. Defaults to FALSE (fail-closed — mirrors ALLOW_IDP_UNLINK): only the exact
    // string 'true' enables it. When on, a signed-in user can link any Google/GitHub identity to
    // their own account (email-ownership is enforced later at email-update time on the backend);
    // when unset/off the strict POSTURE B2 gate applies (the IdP-verified email must already be
    // owned by the session user). Enable per-environment via infra env.
    ALLOW_IDP_LINK_ANY_EMAIL: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
    // TEMPORARY (staging dual-org interim) — see app/resources/sso/idp-auto-create-allowlist.ts
    // and ADR 007. Comma-separated email domains whose IdP-VERIFIED identities may auto-create a
    // user in an org whose login policy disallows registration. Unset/empty (the default, and
    // production) ⇒ fully off: the SSO callback runs its pre-existing logic untouched.
    IDP_AUTO_CREATE_EMAIL_DOMAINS: z.string().optional(),
    // TEMPORARY — the org id(s) the door applies to (comma-separated). REQUIRED alongside the
    // domain list: the callback's target org can fall back to the raw ?organization= query param,
    // so without this pin any registration-off org on the instance would become a valid
    // self-provisioning target. Unset ⇒ the feature is off even if the domain list is set.
    IDP_AUTO_CREATE_ORGS: z.string().optional(),
    // TEMPORARY — companion to the above: the `+<tag>` inserted into the local part when the
    // email already owns a user in ANOTHER org (Zitadel usernames are instance-unique).
    // Defaults to 'staff'. Restricted to local-part-safe characters so a misconfigured value
    // fails at boot instead of as an opaque registration error.
    IDP_AUTO_CREATE_ALIAS_TAG: z
      .string()
      .regex(/^[A-Za-z0-9._-]*$/, 'IDP_AUTO_CREATE_ALIAS_TAG: use letters, digits, . _ - only')
      .optional(),
    // CSP `frame-ancestors` override. Unset ⇒ 'none' (secure default — the auth UI is
    // not embeddable; X-Frame-Options: DENY is kept in lock-step). Set to a space/comma-
    // separated allowlist of full origins (e.g. "https://staging.portal.example.com") in
    // environments that MUST embed the auth UI. Parsed/validated by resolveFrameAncestors
    // (a bare `*` is rejected). NEXT_PUBLIC_FRAME_ANCESTORS is the legacy alias from the
    // old Next.js app — FRAME_ANCESTORS is canonical and wins when both are set.
    FRAME_ANCESTORS: z.string().optional(),
    // Public by design — this key ships in the page HTML. Its partner below is not.
    RECAPTCHA_SITE_KEY: z.string().optional(),
    RECAPTCHA_SECRET_KEY: z.string().optional(),
    // Whether a sign-up address on the disposable-domain list is refused. Default off:
    // the match is recorded (signup_disposable_email, mode observe) and the sign-up proceeds.
    SIGNUP_BLOCK_DISPOSABLE_EMAIL: z
      .string()
      .optional()
      .transform((v) => v === 'true' || v === '1'),
    // Score threshold for sign-up and password sign-in. Unset means no threshold: every score is
    // recorded and none is judged low. Parsed as a number below; out-of-range values fail boot.
    RECAPTCHA_MIN_SCORE: z.string().optional(),
    // Whether a score below RECAPTCHA_MIN_SCORE is rejected. Default off: the low score is
    // recorded as would_reject and the request proceeds, so a threshold can be chosen from data.
    RECAPTCHA_ENFORCE_SCORE: z
      .string()
      .optional()
      .transform((v) => v === 'true' || v === '1'),
    // Sliding Zitadel session idle window (default 7 days) and absolute cap + cookie Max-Age
    // (default 30 days). Both are positive integer seconds.
    SESSION_IDLE_LIFETIME_SECONDS: z.string().optional(),
    SESSION_MAX_LIFETIME_SECONDS: z.string().optional(),
  })
  .superRefine((v, ctx) => {
    if (
      v.NODE_ENV === 'production' &&
      v.AUTH_PROVIDER === 'fake' &&
      !v.ALLOW_FAKE_PROVIDER_IN_PRODUCTION
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_PROVIDER'],
        message:
          'AUTH_PROVIDER=fake is refused in production: it serves seeded test accounts with ' +
          'known passwords. Unset AUTH_PROVIDER to use Zitadel, or set ' +
          'ALLOW_FAKE_PROVIDER_IN_PRODUCTION=true for a deliberate prod-mode fake run',
      });
    }
    // Zitadel creds are only required when the Zitadel adapter is actually selected.
    // AUTH_PROVIDER=fake (prod-mode fake runs: a11y audit, perf, load, opted in above) needs neither.
    const usesZitadel = v.NODE_ENV === 'production' && v.AUTH_PROVIDER !== 'fake';
    if (usesZitadel && !v.ZITADEL_API_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['ZITADEL_API_URL'],
        message: 'ZITADEL_API_URL must be set in production (AUTH_PROVIDER=zitadel)',
      });
    }
    if (usesZitadel && !v.ZITADEL_SERVICE_USER_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['ZITADEL_SERVICE_USER_TOKEN'],
        message: 'ZITADEL_SERVICE_USER_TOKEN must be set in production (AUTH_PROVIDER=zitadel)',
      });
    }
    if (usesZitadel && !v.PUBLIC_ORIGIN) {
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_ORIGIN'],
        message:
          'PUBLIC_ORIGIN must be set in production (AUTH_PROVIDER=zitadel) — verification-email links must not trust the request Host header',
      });
    }
    // The k8s manifest ships `PUBLIC_ORIGIN=https://REPLACE_ME.example` as a placeholder
    // (it passes z.url()). Fail closed if ops forgot to set the real origin at cutover —
    // otherwise verification/reset email links would point at REPLACE_ME.example. Match
    // ONLY the literal placeholder marker so real origins (incl. http://localhost:3000
    // used by acceptance specs) still pass.
    if (usesZitadel && v.PUBLIC_ORIGIN && v.PUBLIC_ORIGIN.includes('REPLACE_ME')) {
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_ORIGIN'],
        message: 'PUBLIC_ORIGIN is still the deployment placeholder — set the real public origin',
      });
    }
    // Half-configured mail delivery: VERIFICATION_MAIL_URL set but the mTLS material isn't —
    // sendVerificationMail's https.Agent gets undefined cert/key/ca, the zitadel-provider
    // webhook rejects the handshake, and every attempt fails SILENTLY (sendVerificationMail
    // never throws — see verification-mail.server.ts). Only checked for https targets: a plain
    // http:// target (the node-spec test harness only, never a real deployment) never builds an
    // Agent at all, so missing certs there are inert, not a bug. An UNSET URL is fine on its own
    // — that's the CRITICAL-1 fallback (signup.service.ts), not this check's concern.
    if (
      v.VERIFICATION_MAIL_URL?.startsWith('https://') &&
      (!v.VERIFICATION_MAIL_CLIENT_CERT_FILE ||
        !v.VERIFICATION_MAIL_CLIENT_KEY_FILE ||
        !v.VERIFICATION_MAIL_CA_CERT_FILE)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['VERIFICATION_MAIL_URL'],
        message:
          'VERIFICATION_MAIL_URL is set to an https URL but VERIFICATION_MAIL_CLIENT_CERT_FILE / ' +
          '_CLIENT_KEY_FILE / _CA_CERT_FILE are not all set — mTLS to the webhook would fail on ' +
          'every call, and that failure is silent at runtime. Set all three, or unset ' +
          'VERIFICATION_MAIL_URL to disable delivery in this environment.',
      });
    }
    // Same half-configured-mTLS trap for the recovery webhook: sendRecoveryMail copies
    // sendVerificationMail's never-throws contract, so a bad handshake fails silently on every
    // recovery request. Shares the VERIFICATION_MAIL_* client material by design (one host).
    if (
      v.RECOVERY_MAIL_URL?.startsWith('https://') &&
      (!v.VERIFICATION_MAIL_CLIENT_CERT_FILE ||
        !v.VERIFICATION_MAIL_CLIENT_KEY_FILE ||
        !v.VERIFICATION_MAIL_CA_CERT_FILE)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['RECOVERY_MAIL_URL'],
        message:
          'RECOVERY_MAIL_URL is set to an https URL but the VERIFICATION_MAIL_* client cert files are not.',
      });
    }
    // A site key without a secret renders the widget and fails every verification.
    if (v.RECAPTCHA_SITE_KEY && !v.RECAPTCHA_SECRET_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['RECAPTCHA_SITE_KEY'],
        message:
          'RECAPTCHA_SITE_KEY is set but RECAPTCHA_SECRET_KEY is not — ' +
          'verification would fail on every request',
      });
    }
    if (v.RECAPTCHA_MIN_SCORE !== undefined) {
      const minScore = Number(v.RECAPTCHA_MIN_SCORE);
      if (v.RECAPTCHA_MIN_SCORE.trim() === '' || !(minScore >= 0 && minScore <= 1)) {
        ctx.addIssue({
          code: 'custom',
          path: ['RECAPTCHA_MIN_SCORE'],
          message: 'RECAPTCHA_MIN_SCORE must be a number from 0 to 1, or unset for no threshold',
        });
      }
    }
    // recaptcha.server.ts's hostname check silently no-ops without PUBLIC_ORIGIN, and it is the
    // only control against token farming with our public site key on another domain.
    if (v.RECAPTCHA_SECRET_KEY && !v.PUBLIC_ORIGIN) {
      ctx.addIssue({
        code: 'custom',
        path: ['RECAPTCHA_SECRET_KEY'],
        message:
          'RECAPTCHA_SECRET_KEY is set but PUBLIC_ORIGIN is not — the reCAPTCHA hostname check ' +
          'would silently no-op, disabling the only control against token farming on another ' +
          'domain using our public site key',
      });
    }
    const parsePositiveSeconds = (raw: string | undefined, path: string): number | undefined => {
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isInteger(n) || n <= 0) {
        ctx.addIssue({
          code: 'custom',
          path: [path],
          message: `${path} must be a positive integer number of seconds`,
        });
        return undefined;
      }
      return n;
    };
    const idleSec = parsePositiveSeconds(
      v.SESSION_IDLE_LIFETIME_SECONDS,
      'SESSION_IDLE_LIFETIME_SECONDS'
    );
    const maxSec = parsePositiveSeconds(
      v.SESSION_MAX_LIFETIME_SECONDS,
      'SESSION_MAX_LIFETIME_SECONDS'
    );
    const effectiveIdle = idleSec ?? DEFAULT_SESSION_IDLE_LIFETIME_SECONDS;
    const effectiveMax = maxSec ?? DEFAULT_SESSION_MAX_LIFETIME_SECONDS;
    if (effectiveMax < effectiveIdle) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_MAX_LIFETIME_SECONDS'],
        message: 'SESSION_MAX_LIFETIME_SECONDS must be >= SESSION_IDLE_LIFETIME_SECONDS',
      });
    }
  })
  .transform((v) => {
    // Fail-closed: unset => required. Only an explicit 'false'/'0' opts out.
    const rawRequireVerification = v.AUTH_EMAIL_VERIFICATION_REQUIRED;
    const requireEmailVerification =
      rawRequireVerification !== 'false' && rawRequireVerification !== '0';
    return {
      ...v,
      ZITADEL_API_URL: v.ZITADEL_API_URL ?? 'http://localhost:8080',
      // Canonical FRAME_ANCESTORS, falling back to the legacy NEXT_PUBLIC_ alias. Still a
      // raw string here (or undefined) — resolveFrameAncestors validates/parses it at the
      // header layer (app/server/middleware/secure-headers.ts).
      FRAME_ANCESTORS: v.FRAME_ANCESTORS,
      // Parse comma-separated trusted hosts into an array (undefined when unset → empty = reject all).
      ZITADEL_TRUSTED_FORWARD_HOSTS: v.ZITADEL_TRUSTED_FORWARD_HOSTS
        ? v.ZITADEL_TRUSTED_FORWARD_HOSTS.split(',')
            .map((h) => h.trim())
            .filter(Boolean)
        : [],
      AUTH_EMAIL_VERIFICATION_REQUIRED: requireEmailVerification,
      // Validated to 0..1 by the superRefine above; undefined means no threshold.
      RECAPTCHA_MIN_SCORE:
        v.RECAPTCHA_MIN_SCORE === undefined ? undefined : Number(v.RECAPTCHA_MIN_SCORE),
      // TEMPORARY (ADR 007): parsed allow-list (lower-cased, empty = off) and alias tag.
      IDP_AUTO_CREATE_EMAIL_DOMAINS: (v.IDP_AUTO_CREATE_EMAIL_DOMAINS ?? '')
        .split(/[,\s]+/)
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean),
      IDP_AUTO_CREATE_ORGS: (v.IDP_AUTO_CREATE_ORGS ?? '')
        .split(/[,\s]+/)
        .map((o) => o.trim())
        .filter(Boolean),
      IDP_AUTO_CREATE_ALIAS_TAG: (v.IDP_AUTO_CREATE_ALIAS_TAG ?? '').trim() || 'staff',
      SESSION_IDLE_LIFETIME_SECONDS:
        v.SESSION_IDLE_LIFETIME_SECONDS !== undefined
          ? Number(v.SESSION_IDLE_LIFETIME_SECONDS)
          : DEFAULT_SESSION_IDLE_LIFETIME_SECONDS,
      SESSION_MAX_LIFETIME_SECONDS:
        v.SESSION_MAX_LIFETIME_SECONDS !== undefined
          ? Number(v.SESSION_MAX_LIFETIME_SECONDS)
          : DEFAULT_SESSION_MAX_LIFETIME_SECONDS,
      // SENTRY_TRACES_SAMPLE_RATE was already transformed to a number by the .pipe() above;
      // preserve the already-parsed value (spread covers it from `v`).
      // PUBLIC_ORIGIN: no default — carried through by `...v`. It is `undefined` only in
      // dev/test/fake (where trustedAppOrigin falls back to the request origin); in
      // production+zitadel it is guaranteed present (the superRefine guard fails boot otherwise).
    };
  });

/** Exported for unit testing only — do not use in application code; use `env` instead. */
export const _envSchema = schema;

export const env = schema.parse(process.env);
