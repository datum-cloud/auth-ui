// app/resources/sso/signed-recaptcha-score.ts
//
// Carries the reCAPTCHA score verified at the IdP button (signup/login action, intent=idp)
// across the IdP round trip to /sso/:provider/callback, which writes it into the new session's
// `recaptcha/score` metadata for the fraud service.
//
// The success URL travels through the browser and the IdP broker in the open, so a bare score
// param would let anyone hand the fraud service whatever score they liked. It is therefore
// SIGNED (signParam, its own purpose tag) together with the time it was issued, and the callback
// drops it unless the signature checks out and it is recent. A dropped score means the metadata
// key is simply left out — it never fails the sign-in.
import { signParam, verifyParam } from '@/server/signed-param';

/** HMAC purpose tag: a signature minted for any other param never validates as this one. */
export const RECAPTCHA_SCORE_PURPOSE = 'sso.recaptchaScore';

/**
 * How long a signed score stays usable. Long enough for a slow IdP login (2FA, account picker),
 * short enough that a lifted URL is not a lasting way to hand out a good score.
 */
export const RECAPTCHA_SCORE_MAX_AGE_MS = 30 * 60 * 1000;

/** Small allowance for clock skew between pods for an issue time in the future. */
const FUTURE_SKEW_MS = 60 * 1000;

/** The query params on the IdP success URL. */
export const RECAPTCHA_SCORE_PARAM = 'recaptchaScore';
export const RECAPTCHA_SCORE_AT_PARAM = 'recaptchaScoreAt';
export const RECAPTCHA_SCORE_SIG_PARAM = 'recaptchaScoreSig';

// What recaptchaMetadataScore emits: "0", "1", or a decimal in between.
const SCORE_SHAPE = /^(0|1)(\.\d{1,17})?$/;

function signedValue(score: string, issuedAtMs: number): string {
  return `${score}|${issuedAtMs}`;
}

/** The three params that carry `score`, issued now. */
export function signRecaptchaScore(
  score: string,
  nowMs: number = Date.now()
): Record<string, string> {
  return {
    [RECAPTCHA_SCORE_PARAM]: score,
    [RECAPTCHA_SCORE_AT_PARAM]: String(nowMs),
    [RECAPTCHA_SCORE_SIG_PARAM]: signParam(RECAPTCHA_SCORE_PURPOSE, signedValue(score, nowMs)),
  };
}

export type SignedScoreVerdict =
  | { ok: true; score: string }
  | { ok: false; reason: 'absent' | 'invalid_signature' | 'expired' | 'malformed' };

/** The score from the callback's params, only if this deployment signed it recently. */
export function readRecaptchaScore(
  params: { score?: string; issuedAt?: string; signature?: string },
  nowMs: number = Date.now()
): SignedScoreVerdict {
  const { score, issuedAt, signature } = params;
  if (!score && !issuedAt && !signature) return { ok: false, reason: 'absent' };
  if (!score || !issuedAt || !SCORE_SHAPE.test(score) || !/^\d{1,16}$/.test(issuedAt)) {
    return { ok: false, reason: 'malformed' };
  }
  const issuedAtMs = Number(issuedAt);
  if (!verifyParam(RECAPTCHA_SCORE_PURPOSE, signedValue(score, issuedAtMs), signature)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  const age = nowMs - issuedAtMs;
  if (age > RECAPTCHA_SCORE_MAX_AGE_MS || age < -FUTURE_SKEW_MS) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, score };
}
