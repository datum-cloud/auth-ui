// cypress/component/server/recaptcha.cy.ts
import { callService } from '../../support/node/call-service';

const RECAPTCHA_ENV = {
  RECAPTCHA_SITE_KEY: 'test-site-key',
  RECAPTCHA_SECRET_KEY: 'test-secret-key',
  PUBLIC_ORIGIN: 'http://localhost:3000',
};

// Mirrors the (unexported) SITEVERIFY_URL constant in recaptcha.server.ts.
const SITEVERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

const ok = (over: Record<string, unknown> = {}) => ({
  success: true,
  score: 0.9,
  action: 'signup',
  hostname: 'localhost',
  challenge_ts: new Date().toISOString(),
  ...over,
});

describe('verifyRecaptcha', () => {
  it('accepts a valid, correctly-actioned, fresh token', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok() },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('valid');
      expect(v.outcome.score).to.equal(0.9);
    });
  });

  it('POSTs the token and secret to the real siteverify endpoint', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok() },
    }).then((v) => {
      const request = v.outcome.request as {
        url: string;
        method?: string;
        hasSecret: boolean;
        hasResponse: boolean;
      };
      expect(request.url).to.equal(SITEVERIFY_URL);
      expect(request.method).to.equal('POST');
      expect(request.hasSecret).to.equal(true);
      expect(request.hasResponse).to.equal(true);
    });
  });

  it('rejects a token minted for a different action', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok({ action: 'signup_code' }) },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('invalid');
      expect(v.outcome.reason).to.equal('action-mismatch');
    });
  });

  it('rejects a token Google itself marks unsuccessful', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok({ success: false }) },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('invalid');
      expect(v.outcome.reason).to.equal('rejected');
    });
  });

  it('rejects a token minted for a different hostname', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok({ hostname: 'evil.com' }) },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('invalid');
      expect(v.outcome.reason).to.equal('hostname-mismatch');
    });
  });

  it('skips the hostname check — and passes — when PUBLIC_ORIGIN is unset', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok({ hostname: 'evil.com' }) },
      recaptchaSkipPublicOrigin: true,
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('valid');
      expect(v.outcome.reason).to.equal('ok');
    });
  });

  // challenge_ts is when the page's challenge was created, not when execute() minted the
  // token. A user who submits hours after page load still holds a token Google accepts.
  it('accepts a Google-verified token whose challenge_ts is hours old', () => {
    const old = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok({ challenge_ts: old }) },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('valid');
      expect(v.outcome.reason).to.equal('ok');
    });
  });

  // Genuine expiry and replay are Google's call, reported as timeout-or-duplicate.
  it('rejects an expired or replayed token Google reports as timeout-or-duplicate', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: { success: false, 'error-codes': ['timeout-or-duplicate'] } },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('invalid');
      expect(v.outcome.reason).to.equal('rejected');
      expect(v.outcome.errorCodes).to.include('timeout-or-duplicate');
    });
  });

  it('reports unavailable — never throws — when Google fails', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { reject: true },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('unavailable');
      expect(v.outcome.reason).to.equal('transport');
    });
  });

  it('rejects a missing token when Google is reachable', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: '', expectedAction: 'signup' },
      recaptchaFetch: { body: { success: false, 'error-codes': ['invalid-input-response'] } },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('invalid');
      expect(v.outcome.reason).to.equal('no-token');
    });
  });

  it('ALLOWS a missing token when Google is unreachable', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: '', expectedAction: 'signup' },
      recaptchaFetch: { reject: true },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('unavailable');
      expect(v.outcome.reason).to.equal('transport');
    });
  });

  // Not one of the brief's six tests, but recaptchaConfigured()'s fail-open contract
  // (an unconfigured deployment must behave exactly as it does today) is untested without it —
  // see the "Note not-configured returns valid" callout in the task-3 brief's Step 3.
  it('is a no-op (fail-open) when reCAPTCHA is not configured', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: {},
      recaptchaInput: { token: '', expectedAction: 'signup' },
    }).then((v) => {
      expect(v.outcome.outcome).to.equal('valid');
      expect(v.outcome.score).to.equal(null);
      expect(v.outcome.reason).to.equal('not-configured');
    });
  });
});

describe('verifyRecaptcha — Google error codes', () => {
  // `rejected` collapses several distinct causes (consumed token, wrong site, bad secret).
  // Twice on staging that ambiguity forced a manual siteverify call to work out which had
  // happened. Carrying Google's own codes makes the log self-explanatory.
  it('carries Google error codes through on a rejection', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: { success: false, 'error-codes': ['timeout-or-duplicate'] } },
    }).then((v) => {
      expect(v.outcome.reason).to.equal('rejected');
      expect(v.outcome.errorCodes).to.deep.equal(['timeout-or-duplicate']);
    });
  });

  // SECURITY: error-codes is external input that lands in a log line. `reason` is a closed
  // literal union for exactly this purpose — anything unrecognised must be collapsed, never
  // echoed, or a hostile response could forge log entries.
  it('never echoes an unrecognised code verbatim', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: {
        body: { success: false, 'error-codes': ['not-a-real-code\n{"level":"error"}'] },
      },
    }).then((v) => {
      expect(v.outcome.errorCodes).to.deep.equal(['unknown']);
    });
  });

  it('omits the field entirely when Google reports no codes', () => {
    callService({
      fn: 'verifyRecaptcha',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok() },
    }).then((v) => {
      expect(v.outcome.reason).to.equal('ok');
      expect(v.outcome.errorCodes).to.equal(undefined);
    });
  });
});

describe('scoreBand', () => {
  // The bands are the only score breakdown the metric carries, so their edges are pinned
  // exactly: each boundary value belongs to the band above it.
  it('maps scores onto bounded bands, with null as none', () => {
    callService({
      fn: 'recaptchaScoreBand',
      recaptchaScores: [null, 0, 0.1, 0.29, 0.3, 0.49, 0.5, 0.69, 0.7, 0.9, 1],
    }).then((v) => {
      expect(v.outcome.bands).to.deep.equal([
        'none',
        'lt03',
        'lt03',
        'lt03',
        '03to05',
        '03to05',
        '05to07',
        '05to07',
        'gte07',
        'gte07',
        'gte07',
      ]);
    });
  });
});

describe('recaptchaRejects — unconfigured keys', () => {
  // A production Zitadel deployment without keys has no bot gate at all. The check still fails
  // open, but it says so on every skipped check, so an alert can key on the event.
  const PRODUCTION_ZITADEL = {
    NODE_ENV: 'production',
    AUTH_PROVIDER: 'zitadel',
    ZITADEL_API_URL: 'http://127.0.0.1:1',
    ZITADEL_SERVICE_USER_TOKEN: 'test-token',
    PUBLIC_ORIGIN: 'http://localhost:3000',
  };

  it('emits signup_recaptcha_unconfigured in production with the zitadel provider', () => {
    callService({
      fn: 'recaptchaRejects',
      env: PRODUCTION_ZITADEL,
      recaptchaInput: { token: '', expectedAction: 'signup' },
    }).then((v) => {
      expect(v.outcome.rejected, 'unconfigured still fails open').to.equal(false);
      const events = v.audit.filter((a) => a.event === 'signup_recaptcha_unconfigured');
      expect(events).to.have.length(1);
      expect(events[0]?.outcome).to.equal('failure');
      expect(events[0]?.action).to.equal('signup');
      expect(v.audit.find((a) => a.event === 'signup_recaptcha_scored')).to.equal(undefined);
    });
  });

  it('stays silent outside production', () => {
    callService({
      fn: 'recaptchaRejects',
      recaptchaInput: { token: '', expectedAction: 'signup' },
    }).then((v) => {
      expect(v.outcome.rejected).to.equal(false);
      expect(v.audit).to.deep.equal([]);
    });
  });

  it('stays silent in a production-mode fake-provider run', () => {
    callService({
      fn: 'recaptchaRejects',
      env: {
        NODE_ENV: 'production',
        AUTH_PROVIDER: 'fake',
        ALLOW_FAKE_PROVIDER_IN_PRODUCTION: 'true',
      },
      recaptchaInput: { token: '', expectedAction: 'signup' },
    }).then((v) => {
      expect(v.outcome.rejected).to.equal(false);
      expect(v.audit.find((a) => a.event === 'signup_recaptcha_unconfigured')).to.equal(undefined);
    });
  });
});

describe('recaptchaMetadataScore — the value the fraud service reads', () => {
  it('maps each verdict to the recaptcha/score metadata value', () => {
    callService({
      fn: 'recaptchaMetadataScore',
      recaptchaVerdicts: [
        { outcome: 'valid', score: 0.9, reason: 'ok' },
        { outcome: 'valid', score: 0.1, reason: 'ok' },
        { outcome: 'valid', score: 0, reason: 'ok' },
        { outcome: 'valid', score: 1, reason: 'ok' },
        { outcome: 'invalid', score: null, reason: 'no-token' },
        { outcome: 'invalid', score: 0.9, reason: 'rejected' },
        { outcome: 'invalid', score: 0.9, reason: 'action-mismatch' },
        { outcome: 'invalid', score: 0.9, reason: 'hostname-mismatch' },
        { outcome: 'unavailable', score: null, reason: 'transport' },
        { outcome: 'valid', score: null, reason: 'not-configured' },
        { outcome: 'valid', score: null, reason: 'ok' },
      ],
    }).then((v) => {
      expect(v.outcome.scores).to.deep.equal([
        '0.9',
        '0.1',
        '0',
        '1',
        // Invalid is "0" whatever score Google attached: a token for the wrong action or host
        // is not this browser's score.
        '0',
        '0',
        '0',
        '0',
        // Absent, not "0": an outage or a missing config says nothing about the person.
        null,
        null,
        null,
      ]);
    });
  });
});

describe('recaptchaGate', () => {
  it('returns the decision and the score from one verification', () => {
    callService({
      fn: 'recaptchaGate',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { body: ok({ score: 0.7 }) },
    }).then((v) => {
      expect(v.outcome).to.deep.equal({ rejected: false, metadataScore: '0.7' });
      expect(v.audit.filter((a) => a.event === 'signup_recaptcha_scored')).to.have.length(1);
    });
  });

  it('rejects an invalid token and scores it "0"', () => {
    callService({
      fn: 'recaptchaGate',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: '', expectedAction: 'signup' },
      recaptchaFetch: { body: { success: false } },
    }).then((v) => {
      expect(v.outcome).to.deep.equal({ rejected: true, metadataScore: '0' });
    });
  });

  it('fails open with no score when Google is unreachable', () => {
    callService({
      fn: 'recaptchaGate',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
      recaptchaFetch: { reject: true },
    }).then((v) => {
      expect(v.outcome).to.deep.equal({ rejected: false, metadataScore: null });
    });
  });

  it('has no score when unconfigured', () => {
    callService({
      fn: 'recaptchaGate',
      recaptchaInput: { token: 'tok', expectedAction: 'signup' },
    }).then((v) => {
      expect(v.outcome).to.deep.equal({ rejected: false, metadataScore: null });
      expect(v.audit).to.deep.equal([]);
    });
  });
});

describe('recaptchaObserve — the IdP buttons', () => {
  it('scores and logs the token like the gate does', () => {
    callService({
      fn: 'recaptchaObserve',
      env: RECAPTCHA_ENV,
      recaptchaInput: { token: 'tok', expectedAction: 'signup_idp' },
      recaptchaFetch: { body: ok({ action: 'signup_idp', score: 0.3 }) },
    }).then((v) => {
      expect(v.outcome.metadataScore).to.equal('0.3');
      const scored = v.audit.find((a) => a.event === 'signup_recaptcha_scored');
      expect(scored?.action).to.equal('signup_idp');
      expect(scored?.verdict).to.equal('valid');
      expect(scored?.band).to.equal('03to05');
    });
  });

  it('never enforces a low score, even with enforcement on', () => {
    callService({
      fn: 'recaptchaObserve',
      env: { ...RECAPTCHA_ENV, RECAPTCHA_MIN_SCORE: '0.5', RECAPTCHA_ENFORCE_SCORE: 'true' },
      recaptchaInput: { token: 'tok', expectedAction: 'signup_idp' },
      recaptchaFetch: { body: ok({ action: 'signup_idp', score: 0.1 }) },
    }).then((v) => {
      expect(v.outcome.metadataScore).to.equal('0.1');
      const scored = v.audit.find((a) => a.event === 'signup_recaptcha_scored');
      // signup_idp is not score-enforced, so a low score is not even a would_reject.
      expect(scored?.decision).to.equal('pass');
    });
  });
});
