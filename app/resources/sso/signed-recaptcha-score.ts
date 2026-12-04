// app/resources/sso/signed-recaptcha-score.ts
//
// Carries the reCAPTCHA score verified at the IdP button (signup/login action, intent=idp)
// across the IdP round trip to /sso/:provider/callback, which writes it into the new session's
// `recaptcha/score` metadata for the fraud service.
//
// The score is bound to the ONE Zitadel IdP intent the click started. Zitadel uses the intent id
// as the OAuth `state` on the authUrl it returns, and appends the same id to the success URL as
// `id`. The start action reads it off the authUrl and sets a cookie named for that intent,
// holding the score, its issue time and the intent id, signed with SESSION_SECRET. The callback
// only trusts the cookie named for its own `id` whose signed intent id matches. A score earned
// on one sign-up cannot be carried to another, because every sign-up is a new intent.
//
// A signature stops a forged or moved score but not a removed one. So with reCAPTCHA configured,
// a NEW account that arrives without a valid cookie for its intent gets "0"
// (callbackRecaptchaScore), and so does one started from a page that runs no reCAPTCHA, which
// sets no cookie. RECAPTCHA_SCORE_UNAVAILABLE, bound the same way, marks a click Google gave no
// score for and leaves the key out. None of this ever fails the sign-in.
import { env } from '@/server/infra/env.server';
import { RECAPTCHA_SCORE_UNAVAILABLE } from '@/server/infra/recaptcha.server';
import { createCookie } from 'react-router';

/**
 * How long a bound score stays usable. Long enough for a slow IdP login (2FA, account picker);
 * the intent binding, not this, is what stops reuse.
 */
export const RECAPTCHA_SCORE_MAX_AGE_MS = 30 * 60 * 1000;

/** Small allowance for clock skew between pods for an issue time in the future. */
const FUTURE_SKEW_MS = 60 * 1000;

// Zitadel ids are numeric; anything outside this shape is not one, and never names a cookie.
const INTENT_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

// What recaptchaMetadataScore emits ("0", "1", or a decimal in between), or the unavailable marker.
const SCORE_SHAPE = /^((0|1)(\.\d{1,17})?|unavailable)$/;

const COOKIE_PREFIX = 'idp-recaptcha-';

type BoundScore = { score: string; issuedAt: number; intentId: string };

function scoreCookie(intentId: string) {
  return createCookie(`${COOKIE_PREFIX}${intentId}`, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/id',
    secure: env.NODE_ENV === 'production',
    secrets: [env.SESSION_SECRET],
    maxAge: RECAPTCHA_SCORE_MAX_AGE_MS / 1000,
  });
}

/** The intent id Zitadel put on an IdP authUrl as the OAuth `state`, if it has a usable one. */
export function intentIdFromAuthUrl(authUrl: string): string | undefined {
  try {
    const state = new URL(authUrl).searchParams.get('state');
    return state && INTENT_ID_SHAPE.test(state) ? state : undefined;
  } catch {
    return undefined;
  }
}

/** The Set-Cookie that binds `score` to the intent `intentId`, issued now. */
export async function bindRecaptchaScore(
  intentId: string,
  score: string,
  nowMs: number = Date.now()
): Promise<string> {
  const value: BoundScore = { score, issuedAt: nowMs, intentId };
  return scoreCookie(intentId).serialize(value);
}

export type SignedScoreVerdict =
  { ok: true; score: string } | { ok: false; reason: 'absent' | 'invalid' | 'expired' };

function isBoundScore(value: unknown): value is BoundScore {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.score === 'string' &&
    typeof v.intentId === 'string' &&
    typeof v.issuedAt === 'number' &&
    Number.isFinite(v.issuedAt)
  );
}

function hasScoreCookie(request: Request, intentId: string): boolean {
  const name = `${COOKIE_PREFIX}${intentId}`;
  return (
    INTENT_ID_SHAPE.test(intentId) &&
    (request.headers.get('cookie') ?? '').split(/;\s*/).some((part) => part.startsWith(`${name}=`))
  );
}

/** The score bound to `intentId`, only if this deployment bound it to that intent recently. */
export async function readRecaptchaScore(
  request: Request,
  intentId: string,
  nowMs: number = Date.now()
): Promise<SignedScoreVerdict> {
  if (!hasScoreCookie(request, intentId)) return { ok: false, reason: 'absent' };
  // parse returns null for a bad signature.
  const value: unknown = await scoreCookie(intentId).parse(request.headers.get('cookie'));
  if (!isBoundScore(value) || value.intentId !== intentId || !SCORE_SHAPE.test(value.score)) {
    return { ok: false, reason: 'invalid' };
  }
  const age = nowMs - value.issuedAt;
  if (age > RECAPTCHA_SCORE_MAX_AGE_MS || age < -FUTURE_SKEW_MS) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, score: value.score };
}

/**
 * A Set-Cookie that expires `intentId`'s score cookie, when the request carries one. The callback
 * sends it on every redirect, so retried IdP clicks don't leave cookies riding on every /id
 * request until they expire.
 */
export async function clearRecaptchaScore(
  request: Request,
  intentId: string | null
): Promise<string | undefined> {
  if (!intentId || !hasScoreCookie(request, intentId)) return undefined;
  return scoreCookie(intentId).serialize('', { maxAge: 0 });
}

/**
 * The score the callback writes to the new session, from the verdict on its intent's cookie: as
 * `recaptcha/score` for a new account, as `recaptcha/login-score` for a sign-in or link of an
 * existing one. undefined leaves the key out.
 *
 * - A verified score is written as is, on every kind of callback.
 * - RECAPTCHA_SCORE_UNAVAILABLE is left out: Google could not say, which says nothing about the
 *   person.
 * - With reCAPTCHA configured, a NEW account gets "0" when the cookie is missing, mis-signed,
 *   bound to another intent or expired. Otherwise a bot whose button score was low could drop
 *   the cookie, or start from a page with no reCAPTCHA, and leave the fraud service with no
 *   score at all.
 * - A sign-in or link of an existing account was scored when the account was created, so it
 *   only ever carries a score that verifies.
 */
export function callbackRecaptchaScore(
  verdict: SignedScoreVerdict,
  opts: { newAccount: boolean; configured: boolean }
): string | undefined {
  if (!verdict.ok) return opts.newAccount && opts.configured ? '0' : undefined;
  if (verdict.score === RECAPTCHA_SCORE_UNAVAILABLE) return undefined;
  return verdict.score;
}
