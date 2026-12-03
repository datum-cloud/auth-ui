import { env } from '@/server/infra/env.server';
import {
  logAuthEvent,
  recordRecaptchaScore,
  type RecaptchaScoreDecision,
  type ScoreBand,
} from '@/server/observability';

export type { ScoreBand };

const SITEVERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';
const REQUEST_TIMEOUT_MS = 2000;

export type RecaptchaReason =
  | 'ok'
  | 'not-configured'
  | 'no-token'
  | 'rejected'
  | 'action-mismatch'
  | 'hostname-mismatch'
  | 'transport';

/**
 * Google's documented siteverify error codes. Anything outside this set collapses to
 * 'unknown': these reach a log line, and echoing arbitrary upstream text there would let a
 * hostile or malfunctioning response forge log entries. Same reasoning that makes
 * RecaptchaReason a closed union rather than a free string.
 */
const KNOWN_ERROR_CODES = [
  'missing-input-secret',
  'invalid-input-secret',
  'missing-input-response',
  'invalid-input-response',
  'invalid-keys',
  'bad-request',
  'timeout-or-duplicate',
] as const;

export type RecaptchaErrorCode = (typeof KNOWN_ERROR_CODES)[number] | 'unknown';

function normaliseErrorCodes(raw: unknown): RecaptchaErrorCode[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  // Bounded: a response claiming hundreds of codes must not become a hundred-field log entry.
  return raw
    .slice(0, 5)
    .map((c) =>
      (KNOWN_ERROR_CODES as readonly unknown[]).includes(c) ? (c as RecaptchaErrorCode) : 'unknown'
    );
}

export type RecaptchaVerdict = {
  outcome: 'valid' | 'invalid' | 'unavailable';
  score: number | null;
  reason: RecaptchaReason;
  /** Google's own codes, allowlisted. Absent when the response carried none. `rejected`
   *  collapses several distinct causes; this is what tells them apart in a log. */
  errorCodes?: RecaptchaErrorCode[];
};

/**
 * Stands in for a score when reCAPTCHA is configured but Google gave none (unreachable, or a
 * valid token with no score). It never reaches session metadata.
 */
export const RECAPTCHA_SCORE_UNAVAILABLE = 'unavailable';

/**
 * The score to bind to an IdP intent the server starts itself, such as domain discovery's
 * auto-redirect to an org's only IdP. There is no button to score, so when reCAPTCHA is
 * configured it binds RECAPTCHA_SCORE_UNAVAILABLE: the callback then leaves the score out rather
 * than scoring a real first-time user "0" for a cookie no page could have set.
 */
export function recaptchaServerStartScore(): string | undefined {
  return recaptchaConfigured() ? RECAPTCHA_SCORE_UNAVAILABLE : undefined;
}

export function recaptchaConfigured(): boolean {
  return Boolean(env.RECAPTCHA_SITE_KEY && env.RECAPTCHA_SECRET_KEY);
}

/** Verifies a token against Google. Never throws — every failure returns a verdict. */
export async function verifyRecaptcha(
  token: string,
  expectedAction: string
): Promise<RecaptchaVerdict> {
  // Read into a local so the fetch below needs no `as string` cast.
  const secret = env.RECAPTCHA_SECRET_KEY;
  if (!secret || !env.RECAPTCHA_SITE_KEY) {
    return { outcome: 'valid', score: null, reason: 'not-configured' };
  }

  // A missing token is ambiguous: a scripted POST, or a real browser during a Google
  // outage. The client cannot tell us which — any "widget failed" flag it sends is one a
  // bot sends too. So we resolve it here: send the empty token anyway, and if Google
  // answers at all, the browser should have minted one and did not.
  let body: {
    success?: boolean;
    score?: number;
    action?: string;
    hostname?: string;
    'error-codes'?: unknown;
  };

  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { outcome: 'unavailable', score: null, reason: 'transport' };
    // `?? {}` guards a 2xx whose body is literally `null`: the reads below sit outside this
    // try, so a TypeError there would escape and break the never-throws contract.
    body = (await res.json()) ?? {};
  } catch {
    return { outcome: 'unavailable', score: null, reason: 'transport' };
  }

  const errorCodes = normaliseErrorCodes(body['error-codes']);

  if (!token) return { outcome: 'invalid', score: null, reason: 'no-token', errorCodes };

  const score = typeof body.score === 'number' ? body.score : null;

  // No local age check: Google enforces expiry and single use itself, answering
  // success=false with timeout-or-duplicate. challenge_ts is when the page's challenge was
  // created, not when execute() minted the token, so aging from it rejects real users.
  if (!body.success) return { outcome: 'invalid', score, reason: 'rejected', errorCodes };
  if (body.action !== expectedAction) {
    return { outcome: 'invalid', score, reason: 'action-mismatch' };
  }

  // The only control against someone farming tokens with our public site key on their own
  // domain. env.server refuses to boot when the secret is set without PUBLIC_ORIGIN, so
  // this guard is a fallback rather than a live skip path.
  if (body.hostname && env.PUBLIC_ORIGIN) {
    const expectedHost = new URL(env.PUBLIC_ORIGIN).hostname;
    if (body.hostname !== expectedHost) {
      return { outcome: 'invalid', score, reason: 'hostname-mismatch' };
    }
  }

  return { outcome: 'valid', score, reason: 'ok' };
}

/**
 * What the gate decided, plus the score in the form session metadata carries it. See
 * recaptchaMetadataScore for what `metadataScore` can hold.
 */
export type RecaptchaGateResult = {
  rejected: boolean;
  metadataScore: string | undefined;
};

/**
 * The full bot gate: verify, record the verdict, and answer whether to reject, along with the
 * score the fraud service should see. `rejected` is true when the caller must return 400 before
 * any Zitadel work.
 *
 * Every account-creating entry point calls this (or recaptchaRejects) rather than
 * verifyRecaptcha directly, so the gated set stays enumerable. Callers must still run it before
 * any account lookup, or the fast reject path becomes an enumeration timing oracle (G7).
 */
export async function recaptchaGate(
  token: string,
  expectedAction: string
): Promise<RecaptchaGateResult> {
  const verdict = await verifyRecaptcha(token, expectedAction);
  const metadataScore = recaptchaMetadataScore(verdict);

  // Unconfigured deployments record no score — otherwise the metric reads as a healthy gate
  // where there is no gate. A production Zitadel deployment says so instead, on every skipped
  // check, so missing keys raise an alert rather than going unnoticed. Still fails open.
  if (verdict.reason === 'not-configured') {
    if (env.NODE_ENV === 'production' && env.AUTH_PROVIDER !== 'fake') {
      logAuthEvent('signup_recaptcha_unconfigured', 'failure', { action: expectedAction });
    }
    return { rejected: false, metadataScore };
  }

  const band = scoreBand(verdict.score);
  const decision = scoreDecision(verdict, expectedAction);

  logAuthEvent(
    'signup_recaptcha_scored',
    verdict.outcome === 'unavailable' ? 'failure' : 'success',
    {
      verdict: verdict.outcome,
      reason: verdict.reason,
      score: verdict.score,
      band,
      decision,
      action: expectedAction,
      ...(verdict.errorCodes ? { errorCodes: verdict.errorCodes } : {}),
    }
  );
  recordRecaptchaScore(expectedAction, band, decision);

  // 'unavailable' is Google failing us, not the caller — fail open.
  return { rejected: verdict.outcome === 'invalid' || decision === 'reject', metadataScore };
}

/** recaptchaGate's decision alone, for callers that have no use for the score. */
export async function recaptchaRejects(token: string, expectedAction: string): Promise<boolean> {
  return (await recaptchaGate(token, expectedAction)).rejected;
}

/**
 * Observe-only: score the token, log and record it exactly as the gate does, and return the
 * metadata score. Never rejects and never throws, whatever the token or Google says.
 *
 * For entry points that must stay ungated — the IdP buttons, whose account is created behind a
 * real OAuth round-trip a bot cannot forge — but whose score the fraud service still wants. The
 * action must not be in SCORE_ENFORCED_ACTIONS, so even the logged decision reads `pass`.
 *
 * When reCAPTCHA is configured but Google gave no score, it returns RECAPTCHA_SCORE_UNAVAILABLE
 * rather than undefined, so the IdP callback can tell "Google could not say" apart from a score
 * cookie that was dropped on the way (signed-recaptcha-score.ts).
 */
export async function recaptchaObserve(
  token: string,
  expectedAction: string
): Promise<string | undefined> {
  let score: string | undefined;
  try {
    score = (await recaptchaGate(token, expectedAction)).metadataScore;
  } catch {
    // verifyRecaptcha never throws; this guards the logging and metrics around it, so a fault
    // there costs the score and nothing else.
  }
  return score ?? (recaptchaConfigured() ? RECAPTCHA_SCORE_UNAVAILABLE : undefined);
}

/**
 * The verdict as the value of the `recaptcha/score` session metadata key, which the fraud
 * service reads. Only ever derived from Google's own answer, never from anything the browser
 * sent:
 *
 *   valid with a score  → that score as a decimal string ("0.9")
 *   invalid             → "0" (no token, rejected, wrong action or wrong hostname: the browser
 *                         had every chance to mint a good token and did not)
 *   not configured,
 *   Google unavailable,
 *   valid with no score → undefined, so the key is left out. None of these says anything about
 *                         the person, and a "0" would read as a bot.
 */
export function recaptchaMetadataScore(verdict: RecaptchaVerdict): string | undefined {
  if (verdict.reason === 'not-configured') return undefined;
  if (verdict.outcome === 'invalid') return '0';
  if (verdict.outcome === 'valid' && verdict.score !== null) return String(verdict.score);
  return undefined;
}

/**
 * Actions a low score may count against. Recovery is left out on purpose: its answers must stay
 * indistinguishable across branches, so it records its band and never rejects on score. So are
 * the IdP button actions (signup_idp, login_idp): those are scored for the fraud service only,
 * and their callers never act on the gate's answer at all.
 */
const SCORE_ENFORCED_ACTIONS: ReadonlySet<string> = new Set([
  'signup',
  'signup_code',
  'login_password',
]);

/**
 * Judges the score alone. Only a valid token with a numeric score below the threshold counts as
 * low; a missing score is never low. Without RECAPTCHA_ENFORCE_SCORE a low score is only
 * recorded as would_reject.
 */
function scoreDecision(verdict: RecaptchaVerdict, action: string): RecaptchaScoreDecision {
  const min = env.RECAPTCHA_MIN_SCORE;
  const isLow =
    verdict.outcome === 'valid' &&
    verdict.score !== null &&
    min !== undefined &&
    verdict.score < min &&
    SCORE_ENFORCED_ACTIONS.has(action);
  if (!isLow) return 'pass';
  return env.RECAPTCHA_ENFORCE_SCORE ? 'reject' : 'would_reject';
}

/** Buckets a score for the metric. Each edge belongs to the band above it. */
export function scoreBand(score: number | null): ScoreBand {
  if (score === null) return 'none';
  if (score < 0.3) return 'lt03';
  if (score < 0.5) return '03to05';
  if (score < 0.7) return '05to07';
  return 'gte07';
}
