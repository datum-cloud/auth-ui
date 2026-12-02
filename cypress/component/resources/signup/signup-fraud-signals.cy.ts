// cypress/component/resources/signup/signup-fraud-signals.cy.ts
//
// The email/passkey sign-up's fraud signals: the MaxMind tracking token and the reCAPTCHA score
// are known at the identifier POST, but the session is minted later (link click or code entry).
// They are parked on the new user as Zitadel user metadata and moved into the session's
// metadata (`maxmind/tracking-token`, `recaptcha/score`) by completeEmailLinkSignup.
//
// CY-TASK: node-side, for real audit output and the signed CSRF round-trip the route specs need.
import type { Scenario, Verdict } from '../../../support/node/scenario';

const BASE_URL = 'https://auth.datum.test';
const ORIGIN = 'https://auth.test';
const SIGNUP_URL = 'http://localhost/id/signup';

const STORED = {
  'signup/maxmind-tracking-token': 'mm-stored',
  'signup/recaptcha-score': '0.9',
};

function run(s: Scenario): Cypress.Chainable<Verdict> {
  return cy.task<Verdict>('callService', s);
}

const userMetadata = (v: Verdict) =>
  ((v.inspect as Record<string, unknown> | undefined)?.userMetadata ?? {}) as Record<
    string,
    Record<string, string>
  >;

const sessionMetadata = (v: Verdict) =>
  (
    (v.inspect as Record<string, unknown> | undefined)?.lastCreateSessionOpts as
      | { metadata?: Record<string, string> }
      | null
      | undefined
  )?.metadata;

describe('registerEmailLinkSignup — stores the fraud signals on the new user', () => {
  const input = {
    email: 'fresh@x.test',
    firstName: 'Fresh',
    lastName: 'User',
    origin: ORIGIN,
    deviceTrackingToken: 'mm-tok',
    recaptchaScore: '0.7',
  };

  it('writes both signals when Zitadel sends the mail itself', () => {
    run({
      fn: 'registerEmailLinkSignup',
      request: { url: `${BASE_URL}/signup` },
      seed: { users: [] },
      signupInput: input,
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(userMetadata(v)).to.deep.equal({
        'user-1': {
          'signup/maxmind-tracking-token': 'mm-tok',
          'signup/recaptcha-score': '0.7',
        },
      });
    });
  });

  it('writes both signals on the returnCode path, before the mail goes out', () => {
    run({
      fn: 'registerEmailLinkSignup',
      request: { url: `${BASE_URL}/signup` },
      seed: { users: [] },
      env: { VERIFICATION_MAIL_URL: 'http://127.0.0.1:58763/webhook' },
      verificationMailListen: true,
      signupInput: input,
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(v.verificationMailReceived?.length).to.equal(1);
      expect(userMetadata(v)['user-1']).to.deep.equal({
        'signup/maxmind-tracking-token': 'mm-tok',
        'signup/recaptcha-score': '0.7',
      });
    });
  });

  it('writes nothing when there are no signals', () => {
    run({
      fn: 'registerEmailLinkSignup',
      request: { url: `${BASE_URL}/signup` },
      seed: { users: [] },
      signupInput: { email: 'quiet@x.test', firstName: 'Q', lastName: 'U', origin: ORIGIN },
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(userMetadata(v)).to.deep.equal({});
    });
  });

  it('writes nothing onto an address that already has an account', () => {
    run({
      fn: 'registerEmailLinkSignup',
      request: { url: `${BASE_URL}/signup` },
      seed: { users: [{ id: 'u1', loginName: 'fresh@x.test', displayName: 'Taken' }] },
      signupInput: input,
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect((v.outcome as { kind: string }).kind).to.equal('sent');
      expect(userMetadata(v)).to.deep.equal({});
    });
  });

  it('a failed metadata write is logged and the sign-up still succeeds', () => {
    run({
      fn: 'registerEmailLinkSignup',
      request: { url: `${BASE_URL}/signup` },
      seed: { users: [] },
      setUserMetadataError: 'UNAVAILABLE',
      signupInput: input,
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect((v.outcome as { kind: string }).kind).to.equal('sent');
      const failure = v.audit?.find((a) => a.event === 'signup_signals_stored');
      expect(failure?.outcome).to.equal('failure');
      expect(failure?.reason).to.equal('UNAVAILABLE');
      expect(v.audit?.find((a) => a.event === 'signup.requested')?.outcome).to.equal('success');
    });
  });
});

describe('completeEmailLinkSignup — moves the stored signals into the session', () => {
  const seed = { users: [{ id: 'u-9', loginName: 'link@x.test', displayName: 'Link' }] };
  const signupInput = {
    email: 'link@x.test',
    firstName: 'Link',
    lastName: 'User',
    userId: 'u-9',
    loginName: 'link@x.test',
  };

  it('puts the stored token and score into the session metadata', () => {
    run({
      fn: 'completeEmailLinkSignup',
      request: { url: `${BASE_URL}/signup/complete` },
      seed,
      userMetadata: { 'u-9': STORED },
      signupInput,
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(sessionMetadata(v)).to.deep.equal({
        'maxmind/tracking-token': 'mm-stored',
        'recaptcha/score': '0.9',
      });
    });
  });

  it('prefers the stored token over one passed in', () => {
    run({
      fn: 'completeEmailLinkSignup',
      request: { url: `${BASE_URL}/signup/complete` },
      seed,
      userMetadata: { 'u-9': STORED },
      signupInput: { ...signupInput, deviceTrackingToken: 'mm-from-query' },
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(sessionMetadata(v)?.['maxmind/tracking-token']).to.equal('mm-stored');
    });
  });

  it('falls back to a passed-in token, and never takes a score from anywhere but storage', () => {
    run({
      fn: 'completeEmailLinkSignup',
      request: { url: `${BASE_URL}/signup/complete` },
      seed,
      signupInput: { ...signupInput, deviceTrackingToken: 'mm-from-query' },
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(sessionMetadata(v)).to.deep.equal({ 'maxmind/tracking-token': 'mm-from-query' });
    });
  });

  it('a failed metadata read is logged and sign-in still completes', () => {
    run({
      fn: 'completeEmailLinkSignup',
      request: { url: `${BASE_URL}/signup/complete` },
      seed,
      userMetadata: { 'u-9': STORED },
      getUserMetadataError: 'UNAVAILABLE',
      signupInput,
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect((v.outcome as { kind: string }).kind).to.equal('redirect');
      expect(sessionMetadata(v)).to.be.undefined;
      const failure = v.audit?.find((a) => a.event === 'signup_signals_loaded');
      expect(failure?.outcome).to.equal('failure');
    });
  });

  it('reads nothing for a wrong code', () => {
    run({
      fn: 'completeEmailLinkSignup',
      request: { url: `${BASE_URL}/signup/complete` },
      seed,
      userMetadata: { 'u-9': STORED },
      signupInput: { ...signupInput, code: 'wrong' },
      recordCalls: ['getUserMetadata'],
    }).then((v) => {
      expect(v.ok).to.be.false;
      expect(v.calls?.getUserMetadata ?? []).to.have.length(0);
    });
  });
});

describe('/signup — the identifier POST hands its signals to the new user', () => {
  const RECAPTCHA_ENV = {
    RECAPTCHA_SITE_KEY: 'test-site-key',
    RECAPTCHA_SECRET_KEY: 'test-secret-key',
    PUBLIC_ORIGIN: 'http://localhost:3000',
    AUTH_EMAIL_DELIVERY_ENABLED: 'true',
  };
  const ok = (score: number) => ({
    success: true,
    score,
    action: 'signup',
    hostname: 'localhost',
  });
  const form = {
    email: 'routed@acme.test',
    firstName: 'Ada',
    lastName: 'Lovelace',
    deviceTrackingToken: 'mm-form',
    recaptchaToken: 'tok',
  };

  it('stores the verified score and the form tracking token', () => {
    run({
      fn: 'signupIndexAction',
      env: RECAPTCHA_ENV,
      seed: { users: [] },
      recaptchaFetch: { body: ok(0.8) },
      request: { url: SIGNUP_URL, form, csrf: true },
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect((v.response?.dataBody as { sent?: boolean }).sent).to.equal(true);
      expect(userMetadata(v)['user-1']).to.deep.equal({
        'signup/maxmind-tracking-token': 'mm-form',
        'signup/recaptcha-score': '0.8',
      });
    });
  });

  it('ignores a score field the browser made up', () => {
    run({
      fn: 'signupIndexAction',
      env: { AUTH_EMAIL_DELIVERY_ENABLED: 'true' },
      seed: { users: [] },
      request: {
        url: SIGNUP_URL,
        form: { ...form, recaptchaScore: '1', 'signup/recaptcha-score': '1' },
        csrf: true,
      },
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      // reCAPTCHA is unconfigured here, so there is no score at all — only the token.
      expect(userMetadata(v)['user-1']).to.deep.equal({
        'signup/maxmind-tracking-token': 'mm-form',
      });
    });
  });

  it('/signup/method stores them too', () => {
    run({
      fn: 'signupMethodAction',
      env: RECAPTCHA_ENV,
      seed: { users: [] },
      recaptchaFetch: { body: ok(0.4) },
      request: {
        url: 'http://localhost/id/signup/method',
        form: {
          intent: 'passkey',
          loginName: 'method@acme.test',
          firstName: 'Ada',
          lastName: 'Lovelace',
          deviceTrackingToken: 'mm-method',
          recaptchaToken: 'tok',
        },
        csrf: true,
      },
      inspect: { userMetadata: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(userMetadata(v)['user-1']).to.deep.equal({
        'signup/maxmind-tracking-token': 'mm-method',
        'signup/recaptcha-score': '0.4',
      });
    });
  });

  it('the code step creates the session with the stored signals', () => {
    run({
      fn: 'signupIndexAction',
      env: { AUTH_EMAIL_DELIVERY_ENABLED: 'true' },
      seed: { users: [{ id: 'u-1', loginName: 'coded@acme.test', displayName: 'C' }] },
      userMetadata: { 'u-1': STORED },
      request: {
        url: SIGNUP_URL,
        form: { intent: 'code', email: 'coded@acme.test', code: 'email-u-1' },
        csrf: true,
      },
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.ok, v.error ?? '').to.be.true;
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({
        'maxmind/tracking-token': 'mm-stored',
        'recaptcha/score': '0.9',
      });
    });
  });
});
