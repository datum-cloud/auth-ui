// app/resources/sso/sso-callback.ts
//
// /sso/:provider/callback loader business logic: resolve intent → decide →
// sign-in/link/register/error. Extracted from sso.service.ts. Pure-internal
// decomposition — the `processIdpCallback` signature + `CallbackQuery`/`CallbackLoaderDeps`
// are unchanged and re-exported through the sso barrel.
import type { AuthProvider } from '@/modules/auth/auth-provider';
import {
  readSessions,
  mostRecent,
  addSession,
  sessionEntryFromSession,
  serializeSessions,
} from '@/modules/auth/session/cookie';
import { serializeLastUsedLogin } from '@/modules/auth/session/last-used-login';
import { serializePasskeyHint } from '@/modules/auth/session/passkey-hint';
import { clearReauthIntent, readReauthIntent } from '@/modules/auth/session/reauth-intent';
import { ProviderError } from '@/modules/auth/types';
import type { IdpIntentResult } from '@/modules/auth/types';
import { authorizeHandbackTarget, ssoErrorRedirect } from '@/resources/shared/next-step-params';
import { resolveOrg } from '@/resources/shared/resolve-org';
import { registerAndLinkIdp } from '@/resources/signup';
import { fraudSessionMetadata } from '@/resources/signup/signup.service';
import { deriveIdpProfileName } from '@/resources/sso/derive-idp-name';
import {
  isAllowlistedIdpEmail,
  resolveAllowlistedRegistration,
} from '@/resources/sso/idp-auto-create-allowlist';
import { decideIdpCallback } from '@/resources/sso/idp-callback';
import { POLICY_ORG_PURPOSE } from '@/resources/sso/idp-return-urls';
import { signInWithIdpIntent, requestScopedProviderReads } from '@/resources/sso/idp-session';
import {
  callbackRecaptchaScore,
  clearRecaptchaScore,
  readRecaptchaScore,
} from '@/resources/sso/signed-recaptcha-score';
import type { SsoOutcome } from '@/resources/sso/sso-outcome';
import { env } from '@/server/infra/env.server';
import { recaptchaConfigured } from '@/server/infra/recaptcha.server';
import { logAuthEvent } from '@/server/observability';
import { verifyParam } from '@/server/signed-param';
import { getOrCreateFingerprintId, userAgentFromRequest } from '@/server/user-agent';
import { providerErrorCode } from '@/utils/errors/auth-error';
import { z } from 'zod';

// ── DI seams ───────────────────────────────────────────────────────

export interface CallbackLoaderDeps {
  retrieveIdpIntent?: (id: string, token: string) => Promise<IdpIntentResult>;
  onAuthEvent?: (event: string, outcome: 'success' | 'failure') => void;
}

// ── /sso/:provider/callback loader ──────────────────────────────────────────────

export const CallbackQuery = z.object({
  id: z.string().min(1),
  token: z.string().min(1),
  link: z.string().optional(),
  requestId: z.string().optional(),
  // Attacker-controllable from the callback URL; POSTURE B2 is fail-closed against a wrong org, but
  // cap the length as defense-in-depth (Zitadel org ids are short numeric strings).
  organization: z.string().max(64).optional(),
  // The POLICY org the START side decided this intent under (idp-return-urls.ts). Feeds
  // `callbackOrg` ONLY — never the findUser lookups below, which stay on raw `organization`.
  //
  // That asymmetry is exactly why it must be AUTHENTICATED and not merely capped. `organization`
  // is attacker-controllable too, but naming a foreign org there also narrows the same-email
  // lookup and poisons createSession's orgId — it fails closed. `policyOrg` is coupled to none of
  // that: it decides `allowRegister` and the auto-create org and nothing else, so an unsigned one
  // is a way to borrow a registration-open org's policy while keeping the lookup instance-wide.
  // Verified against `policyOrgSig` below; anything that fails falls back to `organization`.
  policyOrg: z.string().max(64).optional(),
  // Detached HMAC over `policyOrg`, minted by idpReturnUrls with SESSION_SECRET. base64url
  // SHA-256 is 43 chars; the cap is slack, not a check — verifyParam is the check.
  policyOrgSig: z.string().max(128).optional(),
  // MaxMind device-fingerprint token captured client-side and threaded through the OAuth
  // round-trip (see idp-return-urls.ts) so it can be attached to the resulting session's metadata.
  deviceTrackingToken: z.string().optional(),
});

/**
 * /sso/:provider/callback loader logic. Validates the query, resolves the IdP intent + the
 * ceremony session user (server-side only — never trusts a client userId), runs the
 * decideIdpCallback decision, and dispatches the resulting sign-in / link / register / error
 * branch. ProviderErrors during intent-fetch/decision redirect to the branded error page and
 * emit a failure audit event; unknown errors re-throw to the root ErrorBoundary.
 */
export async function processIdpCallback(
  provider: AuthProvider,
  request: Request,
  slugParam: string | undefined,
  deps: CallbackLoaderDeps = {}
): Promise<SsoOutcome> {
  const outcome = await resolveIdpCallback(provider, request, slugParam, deps);
  if (outcome.kind !== 'redirect') return outcome;
  // The intent's reCAPTCHA score cookie has been read (or never will be): expire it on every
  // way out, success or error.
  const intentId = new URL(request.url).searchParams.get('id');
  const recaptchaClearCookie = await clearRecaptchaScore(request, intentId);
  return recaptchaClearCookie ? { ...outcome, recaptchaClearCookie } : outcome;
}

async function resolveIdpCallback(
  provider: AuthProvider,
  request: Request,
  slugParam: string | undefined,
  deps: CallbackLoaderDeps
): Promise<SsoOutcome> {
  const url = new URL(request.url);
  const parsed = CallbackQuery.safeParse(Object.fromEntries(url.searchParams));
  const slug = slugParam ?? 'idp';

  // Account-linking policy flags (read once at the orchestration boundary; the pure
  // decideIdpCallback receives them as booleans and never imports env).
  const allowAutoLink = env.ALLOW_IDP_AUTO_LINK;
  const allowLinkAnyEmail = env.ALLOW_IDP_LINK_ANY_EMAIL;

  // DI: tests can inject retrieveIdpIntent; production delegates to the resolved provider.
  const doRetrieveIdpIntent =
    deps.retrieveIdpIntent ??
    ((id: string, token: string) => provider.retrieveIdpIntent(id, token));

  if (!parsed.success) {
    // Validation failed (e.g. missing id/token) — parsed.data is unavailable, so read
    // requestId/organization directly off the raw URL (best-effort; it only rides through to the
    // error page's "Back to sign in" link). Cap the length to match CallbackQuery's max(64)
    // defense-in-depth — an oversized `organization` is itself one way to land in this branch, so
    // don't let the raw read bypass the cap the validated path applies.
    const rawRequestId = url.searchParams.get('requestId')?.slice(0, 64) ?? undefined;
    const rawOrganization = url.searchParams.get('organization')?.slice(0, 64) ?? undefined;
    return {
      kind: 'redirect',
      location: ssoErrorRedirect(slug, 'context-missing', rawRequestId, rawOrganization),
    };
  }

  const { id, token, link, requestId, organization, policyOrg, policyOrgSig, deviceTrackingToken } =
    parsed.data;

  // AUTHENTICATE the reCAPTCHA score the start action bound to THIS intent
  // (signed-recaptcha-score.ts). A sign-in or link keeps only a score that verifies; a new
  // account (auto-create) gets "0" for one that is missing, mis-signed, bound to another intent
  // or expired when reCAPTCHA is configured (callbackRecaptchaScore). Never fails the sign-in —
  // this is a fraud signal, not a gate. Only the new account's score is written as
  // `recaptcha/score`, the sign-up signal the fraud service reads; a sign-in or link of an
  // existing account writes `recaptcha/login-score`, so it can never replace that signal.
  const scoreVerdict = await readRecaptchaScore(request, id);
  const recaptchaIsConfigured = recaptchaConfigured();
  const loginRecaptchaScore = callbackRecaptchaScore(scoreVerdict, {
    newAccount: false,
    configured: recaptchaIsConfigured,
  });
  const newAccountRecaptchaScore = callbackRecaptchaScore(scoreVerdict, {
    newAccount: true,
    configured: recaptchaIsConfigured,
  });
  // A missing cookie is only worth logging when a button could have set one.
  if (!scoreVerdict.ok && (scoreVerdict.reason !== 'absent' || recaptchaIsConfigured)) {
    logAuthEvent('idp_recaptcha_score', 'failure', { reason: scoreVerdict.reason, requestId });
  }

  // AUTHENTICATE the policy org before it is allowed to influence anything. An unsigned or
  // mis-signed value is treated as absent — the callback falls back to `organization`, i.e. to
  // exactly the behavior it had before the param existed. Logged (org ids are not PII) because a
  // signature failure here is either tampering or a SESSION_SECRET rotation mid-flight, and both
  // are worth seeing.
  let verifiedPolicyOrg: string | undefined;
  if (policyOrg) {
    if (verifyParam(POLICY_ORG_PURPOSE, policyOrg, policyOrgSig)) {
      verifiedPolicyOrg = policyOrg;
    } else {
      // snake_case per the P5+ naming convention, and the same `invalid_signature` reason the
      // `sessions` cookie's tamper signal uses — one vocabulary for "we did not mint this".
      logAuthEvent('idp_policy_org', 'failure', {
        reason: 'invalid_signature',
        requestId,
        policyOrg,
      });
    }
  }

  // Ensure the fingerprintId cookie exists for this browser. The SAME minted id feeds
  // every createSession userAgent below (no first-session gap); fingerprintCookie is
  // null on reuse and rides out on the redirect that finalizes the sign-in.
  const [fingerprintId, fingerprintCookie] = getOrCreateFingerprintId(request);

  // RE-AUTH cleanup: if a re-auth intent is in flight, every terminal branch below that
  // establishes a session (sign-in handles its own clear + mismatch check inside
  // signInWithIdpIntent; link / auto-link / auto-create / link-needs-auth use this) must clear the
  // marker. Otherwise a stale intent would gate a later unrelated login within its 10-min window
  // (e.g. the link-needs-auth → /login → password step would false-mismatch the link target).
  const reauthClear = (await readReauthIntent(request)) ? await clearReauthIntent() : undefined;

  // Wrap the intent-fetch + session-resolution + decision block so a transient
  // ProviderError redirects to the branded error page and emits a failure audit event instead
  // of producing a raw 500. Unknown errors (non-ProviderError) re-throw so the root
  // ErrorBoundary handles them.
  let intent: IdpIntentResult;
  let entries: Awaited<ReturnType<typeof readSessions>>;
  let decision: ReturnType<typeof decideIdpCallback>;
  // TEMPORARY (ADR 007) allow-list state, read again by the auto-create branch below.
  let allowlisted: boolean | undefined;
  let registerEmail: string | undefined;
  let aliased = false;
  // Resolve the effective org for this callback ceremony — policy-org-first (the org the START
  // side decided the intent under, see idp-return-urls.ts), then the URL `?organization=`, then
  // the ZITADEL_DEFAULT_ORG_ID env pin, then the provider's instance Default Organization.
  // Hoisted before the try block so both the decision try and the auto-create switch case
  // can reference it. This resolved org feeds the allowRegister gate (getLoginSettings) and
  // the auto-create register call so a bare (no ?organization=) flow always has a concrete
  // org, preventing Zitadel's FAILED_PRECONDITION on addHumanUser with no org.
  //
  // `policyOrg` participates HERE and nowhere else. Without it, a start that resolved its IdP
  // list under the found user's own org (e.g. /login/method's sole-linked-IdP auto-start) landed
  // here with `organization` still undefined and had allowRegister decided by the DEFAULT org —
  // a different policy from the one that offered the provider in the first place.
  // NOTE: findUser calls below deliberately stay on raw `organization` (instance-wide lookup),
  // which is exactly why the policy org rides in its OWN param instead of widening this one —
  // and why only the SIGNATURE-VERIFIED value may be used here.
  const callbackOrg = await resolveOrg(provider, verifiedPolicyOrg ?? organization);

  try {
    intent = await doRetrieveIdpIntent(id, token);

    // Resolve the active ceremony user server-side — NEVER trust a client-supplied userId.
    entries = await readSessions(request);
    const recent = mostRecent(entries);

    // The ceremony-session resolution and the login-settings fetch are independent
    // pre-decision reads — run them concurrently instead of serially. getSession goes through
    // the request-scoped read cache so a later overlapping lookup in the same request is free.
    const reads = requestScopedProviderReads(provider, request);
    const sessionUserIdP: Promise<string | null> = recent
      ? // recent.id is a SESSION id, not a user id — getUser(recent.id) was
        // semantically wrong and a wasted call. Resolve the user directly from the session.
        reads
          .getSession(recent.id, recent.token)
          .then((session) => session?.user?.id ?? null)
          // A stale/expired/invalid ceremony-session entry must not abort a fresh IdP sign-in.
          // (Zitadel getSession throws NOT_FOUND for an expired session.) Treat as no user.
          .catch(() => null)
      : Promise.resolve(null);
    // BUG 2 fix: read allowRegister from the org we'll register into (callbackOrg), not
    // instance-level (raw organization). On a bare flow organization is undefined, so the
    // instance settings could allow/deny differently from the target org's policy.
    const settingsP = provider.getLoginSettings(callbackOrg);

    const [sessionUserId, settings] = await Promise.all([sessionUserIdP, settingsP]);

    // TEMPORARY (staging dual-org interim, ADR 007 — see idp-auto-create-allowlist.ts): an
    // IdP-verified email from an allow-listed domain may register into an org whose policy
    // disallows registration. Off (production) whenever IDP_AUTO_CREATE_EMAIL_DOMAINS is unset.
    allowlisted =
      link !== 'true' &&
      !intent.userId &&
      !settings.allowRegister &&
      // Pinned to the listed org(s): callbackOrg can fall back to the raw ?organization= param.
      callbackOrg !== undefined &&
      env.IDP_AUTO_CREATE_ORGS.includes(callbackOrg) &&
      isAllowlistedIdpEmail(intent.draft, env.IDP_AUTO_CREATE_EMAIL_DOMAINS);
    const creationAllowed = settings.allowRegister || allowlisted;

    // Resolve a same-email account ONLY on the register path (not linked, not a link ceremony,
    // creation allowed, draft present) — keeps the lookup off the sign-in path.
    let existingAccount: { userId: string; hasPassword: boolean } | null = null;
    if (link !== 'true' && !intent.userId && creationAllowed && intent.draft?.email) {
      let existingId: string | undefined;
      if (allowlisted) {
        const plan = await resolveAllowlistedRegistration(provider, {
          email: intent.draft.email,
          targetOrg: callbackOrg,
          aliasTag: env.IDP_AUTO_CREATE_ALIAS_TAG,
        });
        if (plan.kind === 'existing') existingId = plan.userId;
        else ({ email: registerEmail, aliased } = plan);
      } else {
        existingId = (await provider.findUser(intent.draft.email, organization))?.id;
      }
      if (existingId) {
        // hasPassword only changes the decision when auto-link is enabled; skip the extra RPC
        // when ALLOW_IDP_AUTO_LINK is off (existence alone yields the account-exists hard error).
        const hasPassword = allowAutoLink
          ? (await provider.listAuthMethods(existingId)).includes('password')
          : false;
        existingAccount = { userId: existingId, hasPassword };
      }
    }

    // POSTURE B2: only when ALLOW_IDP_LINK_ANY_EMAIL is OFF do we resolve the Datum account that
    // OWNS the IdP's verified email (link+fresh-identity case). When any-email linking is on, the
    // decision ignores the owner, so the lookup is skipped entirely.
    let linkEmailOwnerUserId: string | null = null;
    if (
      !allowLinkAnyEmail &&
      link === 'true' &&
      !intent.userId &&
      intent.draft?.emailVerified &&
      intent.draft.email
    ) {
      const owner = await provider.findUser(intent.draft.email, organization);
      linkEmailOwnerUserId = owner?.id ?? null;
    }

    decision = decideIdpCallback({
      intent,
      link: link === 'true',
      sessionUserId,
      creationAllowed,
      existingAccount,
      linkEmailOwnerUserId,
      allowAutoLink,
      allowLinkAnyEmail,
    });
    // Account-link-by-email decision: a fresh external IdP whose verified email matches an
    // existing account. Logged (PII-safe) so this new "sign in to link" / silent-auto-link path
    // is diagnosable. auto-link fires only when the IdP email is verified AND the existing account
    // has no password; otherwise the user must authenticate first (link-needs-auth).
    if (decision.kind === 'link-needs-auth') {
      logAuthEvent('idp.link', 'failure', {
        reason: 'needs_auth',
        requestId,
        idpId: intent.information?.idpId,
        emailVerified: intent.draft?.emailVerified ?? false,
        existingHasPassword: existingAccount?.hasPassword ?? false,
      });
    } else if (decision.kind === 'auto-link') {
      logAuthEvent('idp.link', 'success', {
        reason: 'auto_linked',
        requestId,
        idpId: intent.information?.idpId,
      });
    }

    // Diagnostic (PII-safe): trace WHY an explicit link ceremony resolved as it did, so staging
    // logs explain an access-denied without guesswork. Only on the link path (link=true), which is
    // low volume. Surfaces the flag + the shape discriminators — read it as:
    //   intentMapped=true, intentMatchesSession=false  → Shape 1: identity already linked elsewhere
    //   intentMapped=false, allowLinkAnyEmail=false     → Shape 2 B2: emailVerified / owner checks
    //   allowLinkAnyEmail=true                          → fresh identity should link (never denied)
    // NO email/loginName VALUES are logged (audit PII guard) — only booleans + idpId + reason.
    if (link === 'true') {
      logAuthEvent('idp_link_decision', decision.kind === 'error' ? 'failure' : 'success', {
        requestId,
        idpId: intent.information?.idpId,
        decision: decision.kind,
        reason: decision.kind === 'error' ? decision.reason : undefined,
        allowLinkAnyEmail,
        intentMapped: intent.userId != null, // false ⇒ fresh identity (Shape 2)
        intentMatchesSession: intent.userId != null && intent.userId === sessionUserId,
        sessionPresent: sessionUserId != null,
        emailVerified: intent.draft?.emailVerified ?? false,
        emailOwnerResolved: linkEmailOwnerUserId != null,
        emailOwnerMatchesSession:
          linkEmailOwnerUserId != null && linkEmailOwnerUserId === sessionUserId,
      });
    }
  } catch (err) {
    if (err instanceof ProviderError) {
      deps.onAuthEvent?.('idp.signin', 'failure');
      logAuthEvent('idp.signin', 'failure', { reason: err.code, requestId });
      return {
        kind: 'redirect',
        location: ssoErrorRedirect(slug, providerErrorCode(err.code), requestId, organization),
      };
    }
    throw err; // unknown → root ErrorBoundary renders the branded page
  }

  switch (decision.kind) {
    case 'sign-in': {
      let setCookie: string;
      let target: string;
      let reauthClearCookie: string | undefined;
      try {
        ({ setCookie, target, reauthClearCookie } = await signInWithIdpIntent(provider, request, {
          idpIntentId: id,
          idpIntentToken: token,
          userId: decision.userId,
          requestId,
          organization,
          fallbackLoginName: intent.information.idpUserName,
          userAgent: userAgentFromRequest(request, fingerprintId),
          deviceTrackingToken,
          recaptchaLoginScore: loginRecaptchaScore,
        }));
      } catch (err) {
        if (err instanceof ProviderError) {
          deps.onAuthEvent?.('idp.signin', 'failure');
          logAuthEvent('idp.signin', 'failure', {
            userId: decision.userId,
            idpId: intent.information.idpId,
            requestId,
            reason: err.code,
          });
          return {
            kind: 'redirect',
            location: ssoErrorRedirect(slug, providerErrorCode(err.code), requestId, organization),
          };
        }
        const reason = err instanceof Error ? err.message : 'unknown';
        logAuthEvent('idp.signin', 'failure', {
          userId: decision.userId,
          idpId: intent.information.idpId,
          requestId,
          reason,
        });
        throw err;
      }
      logAuthEvent('idp.signin', 'success', {
        userId: decision.userId,
        idpId: intent.information.idpId,
        requestId,
      });
      const lastUsedCookie = await serializeLastUsedLogin(`idp:${intent.information.idpId}`);
      const passkeyHintCookie = await serializePasskeyHint(intent.information.idpUserName);
      return {
        kind: 'redirect',
        location: target,
        setCookie,
        lastUsedCookie,
        passkeyHintCookie,
        fingerprintCookie: fingerprintCookie ?? undefined,
        reauthClearCookie,
      };
    }

    case 'link':
    case 'auto-link': {
      try {
        await provider.addIdpLink(decision.userId, decision.link);

        // Task 6: on auto-link, mark the email verified immediately — the IdP has already
        // vouched for it and Zitadel's account stays "unverified" otherwise. Best-effort:
        // a failure here must NOT abort the link/createSession/redirect (the IdP link itself
        // succeeded and the sign-in is valid). Do NOT emit an idp.link 'failure' audit event
        // for a verify-only side-effect.
        if (decision.kind === 'auto-link' && intent.draft?.email) {
          try {
            await provider.markEmailVerified(decision.userId);
          } catch {
            // best-effort: the IdP already vouched for the email; if the verify call fails the
            // account simply stays unverified (prior behavior) — never block the link + sign-in.
          }
        }

        const metadata = fraudSessionMetadata({
          deviceTrackingToken,
          recaptchaLoginScore: loginRecaptchaScore,
        });
        const session = await provider.createSession(
          { idpIntent: { idpIntentId: id, idpIntentToken: token } },
          {
            requestId,
            orgId: organization,
            userId: decision.userId,
            userAgent: userAgentFromRequest(request, fingerprintId),
            metadata,
          }
        );
        // Same identity-key rule as idp-session.ts (issue #1485): the cookie's loginName is NOT a
        // display hint — byLoginName() keys on it, findUser() is called with it, /accounts compares
        // it against the session user, and it is what the passkey-hint cookie below carries into
        // arm-login-passkey's findUser(hint). intent.information.idpUserName is the IDP-SIDE name,
        // which for GitHub is the bare handle ('octocat'), not the Zitadel loginName
        // ('octocat@datum.net'). createSession already read the full Session entity back, so the
        // canonical name is in hand here without reinstating the getUser() RPC this path dropped.
        const loginName = session.user?.loginName ?? intent.information.idpUserName;
        const next = addSession(
          entries,
          sessionEntryFromSession(session, { loginName, organization, requestId })
        );
        logAuthEvent('idp.link', 'success', {
          userId: decision.userId,
          idpId: decision.link.idpId,
          requestId,
          auto: decision.kind === 'auto-link',
        });
        // Thread the just-created session id so /authorize finishes the callback via
        // resolveOidc's explicit-sessionId hand-back (runCallback) instead of re-running
        // decideAuthorize — without it a prompt=select_account / prompt=login ceremony loops
        // straight back to /accounts (or /login). Mirrors the password path's hand-back.
        const target = authorizeHandbackTarget(requestId, session.id);
        const lastUsedCookie = await serializeLastUsedLogin(`idp:${decision.link.idpId}`);
        const passkeyHintCookie = await serializePasskeyHint(loginName);
        return {
          kind: 'redirect',
          location: target,
          setCookie: await serializeSessions(next),
          lastUsedCookie,
          passkeyHintCookie,
          fingerprintCookie: fingerprintCookie ?? undefined,
          reauthClearCookie: reauthClear,
        };
      } catch (err) {
        if (err instanceof ProviderError) {
          deps.onAuthEvent?.('idp.link', 'failure');
          logAuthEvent('idp.link', 'failure', {
            userId: decision.userId,
            reason: err.code,
            requestId,
          });
          // ALREADY_EXISTS means this IdP identity is already linked to a DIFFERENT
          // Datum account. The generic providerErrorCode() collapses it to `signin_failed`
          // ("Could not complete sign-in") which is misleading — the user needs to know the
          // identity belongs elsewhere. Surface a distinct, accurate reason that reuses the
          // existing access-denied copy ("That identity belongs to a different account.").
          const reason =
            err.code === 'ALREADY_EXISTS'
              ? 'identity-linked-elsewhere'
              : providerErrorCode(err.code);
          return {
            kind: 'redirect',
            location: ssoErrorRedirect(slug, reason, requestId, organization),
          };
        }
        throw err; // unknown → root ErrorBoundary
      }
    }

    case 'link-needs-auth': {
      logAuthEvent('idp.link.denied', 'failure', { reason: 'account-exists', requestId });
      // Accepted PII tradeoff: the IdP-vouched email pre-fills the "sign in to link" form, so it
      // rides in the /login redirect (Location header, browser history, proxy logs). Fine for UX;
      // swap to an opaque one-time token if strict PII minimization becomes a requirement.
      const qs = new URLSearchParams({ loginName: decision.email, notice: 'link-existing' });
      if (requestId) qs.set('requestId', requestId);
      if (organization) qs.set('organization', organization);
      // Clear any in-flight re-auth intent: this redirects to /login for a DIFFERENT (link-target)
      // identity, which would otherwise false-mismatch at the password step and abort the link flow.
      return {
        kind: 'redirect',
        location: `/login?${qs.toString()}`,
        reauthClearCookie: reauthClear,
      };
    }

    case 'auto-create': {
      // New IdP user: auto-create (email already verified by the IdP), link, and sign in
      // directly — no /signup/method hop needed.
      try {
        // GitHub (and some other IdPs) return no given/family name — often only the login.
        // Derive Zitadel-valid non-empty names (displayName split → idpUserName fallback) so
        // addHumanUser's profile.givenName/familyName length constraint is satisfied.
        const { firstName, lastName } = deriveIdpProfileName({
          firstName: decision.draft.firstName,
          lastName: decision.draft.lastName,
          displayName: decision.draft.displayName,
          idpUserName: decision.link.idpUserName,
        });
        // BUG 1 fix: pass callbackOrg (resolved default org) instead of raw organization
        // so addHumanUser always receives a concrete org. Raw organization is undefined on a
        // bare (no ?organization=) flow, which causes Zitadel's FAILED_PRECONDITION.
        const result = await registerAndLinkIdp(provider, entries, {
          // registerEmail is the `+<tag>` alias on the allow-list path (ADR 007), else the IdP email.
          email: registerEmail ?? decision.draft.email ?? '',
          firstName,
          lastName,
          organization: callbackOrg,
          requestId,
          idpId: decision.link.idpId,
          idpUserId: decision.link.idpUserId,
          idpUserName: decision.link.idpUserName,
          idpIntentId: id,
          idpIntentToken: token,
          emailVerified: intent.draft?.emailVerified ?? false,
          userAgent: userAgentFromRequest(request, fingerprintId),
          deviceTrackingToken,
          recaptchaScore: newAccountRecaptchaScore,
        });
        // Audit the created account (no email — PII guard). viaDomainAllowlist/aliased are the
        // TEMPORARY ADR 007 fields; they read false everywhere the flag is unset.
        logAuthEvent('idp.register', 'success', {
          requestId,
          idpId: decision.link.idpId,
          viaDomainAllowlist: allowlisted === true,
          aliased,
        });
        const lastUsedCookie = await serializeLastUsedLogin(`idp:${decision.link.idpId}`);
        const passkeyHintCookie = result.loginName
          ? await serializePasskeyHint(result.loginName)
          : undefined;
        return {
          kind: 'redirect',
          location: result.target,
          setCookie: await serializeSessions(result.sessions),
          lastUsedCookie,
          passkeyHintCookie,
          fingerprintCookie: fingerprintCookie ?? undefined,
          reauthClearCookie: reauthClear,
        };
      } catch (err) {
        if (err instanceof ProviderError) {
          deps.onAuthEvent?.('idp.register', 'failure');
          logAuthEvent('idp.register', 'failure', { reason: err.code, requestId });
          // 755-K1: ALREADY_EXISTS here means the same-email collision pre-check (findUser)
          // missed a real account — mirrors the `link` branch's ALREADY_EXISTS handling above
          // (a distinct reason, not the generic providerErrorCode() signin_failed fallback) so
          // the user learns an account already exists instead of hitting a dead end.
          const reason =
            err.code === 'ALREADY_EXISTS' ? 'registration-conflict' : providerErrorCode(err.code);
          return {
            kind: 'redirect',
            location: ssoErrorRedirect(slug, reason, requestId, organization),
          };
        }
        throw err; // unknown → root ErrorBoundary
      }
    }

    case 'error': {
      logAuthEvent('idp.link.denied', 'failure', {
        reason: decision.reason,
        idpId: intent.information.idpId,
        requestId,
      });
      return {
        kind: 'redirect',
        location: ssoErrorRedirect(slug, decision.reason, requestId, organization),
      };
    }

    default: {
      const exhausted: never = decision;
      throw new Error(`Unhandled decision type: ${exhausted}`);
    }
  }
}
