// cypress/component/resources/sso/sso-recaptcha-score.cy.ts
//
// The IdP button's reCAPTCHA score is bound to the ONE Zitadel intent the click started, in a
// signed cookie named for that intent (signed-recaptcha-score.ts), and lands in the new session's
// `recaptcha/score` metadata next to `maxmind/tracking-token`. That key is the SIGN-UP signal the
// fraud service reads from the user's newest session that has it, so a sign-in or link of an
// existing account writes `recaptcha/login-score` instead. With reCAPTCHA unconfigured,
// anything the callback cannot authenticate is dropped and the session goes without the key.
// With it configured, a new account gets "0" for a cookie that is missing, mis-signed, bound to
// another intent or expired. None of it ever fails the sign-in.
//
// Node-bound: the cookie is signed with SESSION_SECRET, and the callback emits real audit.
import { callService, type Scenario, type Verdict } from '../../../support/node/call-service';
import { boundScoreCookie } from '../../../support/recaptcha-score-cookie';

const REGISTER_INTENT: Scenario['idpIntent'] = {
  userId: null,
  information: { idpId: 'idp-g', idpUserId: 'g-1', idpUserName: 'new@gmail.com' },
  draft: { email: 'new@gmail.com', firstName: 'New', lastName: 'User', emailVerified: true },
};

const RECAPTCHA_ENV = {
  RECAPTCHA_SITE_KEY: 'test-site-key',
  RECAPTCHA_SECRET_KEY: 'test-secret-key',
  PUBLIC_ORIGIN: 'http://localhost:3000',
};

const CB = (query: string) => `https://auth.localtest.me/sso/google/callback?${query}`;

const sessionMetadata = (v: Verdict) =>
  (v.inspect?.lastCreateSessionOpts as { metadata?: Record<string, string> } | null)?.metadata;

const scoreAudit = (v: Verdict) => v.audit.find((a) => a.event === 'idp_recaptcha_score');

const autoCreate = (request: Scenario['request'], configured = false) =>
  callService({
    fn: 'processIdpCallback',
    slug: 'google',
    ...(configured ? { env: RECAPTCHA_ENV } : {}),
    seed: {},
    idpIntent: REGISTER_INTENT,
    request,
    inspect: { lastCreateSessionOpts: true },
  });

const configuredAutoCreate = (request: Scenario['request']) => autoCreate(request, true);

const signInExisting = (request: Scenario['request'], configured = false) =>
  callService({
    fn: 'processIdpCallback',
    slug: 'google',
    ...(configured ? { env: RECAPTCHA_ENV } : {}),
    seed: { users: [{ id: 'u-1', loginName: 'linked@idp.test', displayName: 'Linked' }] },
    idpIntent: {
      userId: 'u-1',
      information: { idpId: 'idp-g', idpUserId: 'g-linked', idpUserName: 'linked@idp.test' },
      draft: null,
    },
    request,
    inspect: { lastCreateSessionOpts: true },
  });

describe('processIdpCallback — reCAPTCHA score bound to the intent', () => {
  it("expires the intent's score cookie on the way out, success or error", () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.9' },
    }).then((v) => {
      const cleared = (v.response?.setCookies ?? []).find((c) =>
        c.startsWith('idp-recaptcha-intent-1=')
      );
      expect(cleared, 'cleared on success').to.match(/Max-Age=0/i);
    });
    autoCreate({
      // No token: the callback bails out to the error page.
      url: CB('id=intent-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.9' },
    }).then((v) => {
      expect(v.response?.location ?? '').to.include('error');
      const cleared = (v.response?.setCookies ?? []).find((c) =>
        c.startsWith('idp-recaptcha-intent-1=')
      );
      expect(cleared, 'cleared on error').to.match(/Max-Age=0/i);
    });
    autoCreate({ url: CB('id=intent-1&token=tok-1') }).then((v) => {
      expect(
        (v.response?.setCookies ?? []).some((c) => c.startsWith('idp-recaptcha-')),
        'nothing to clear, no header'
      ).to.equal(false);
    });
  });

  it('auto-create writes the bound score and the tracking token into the new session', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1&deviceTrackingToken=mm-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.9' },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({
        'maxmind/tracking-token': 'mm-1',
        'recaptcha/score': '0.9',
      });
      expect(scoreAudit(v), 'a good cookie is not a failure').to.equal(undefined);
    });
  });

  it('writes an invalid-token "0" score just the same', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0' },
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
    });
  });

  it('keeps a score that is 29 minutes old', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.3', ageMs: 29 * 60 * 1000 },
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0.3' });
    });
  });

  it("sign-in of an existing, linked user carries its score as the login's, not the sign-up's", () => {
    signInExisting({
      url: CB('id=intent-si&token=tok-si'),
      recaptchaScoreCookie: { intentId: 'intent-si', score: '0.7' },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/login-score': '0.7' });
    });
  });

  it("a returning user's later login cannot replace the sign-up score", () => {
    // The fraud service reads `recaptcha/score` from the newest session that has it. A bot that
    // signed up with a low score and later logs in with a high one must leave the sign-up's
    // session as the newest that has it.
    signInExisting({
      url: CB('id=intent-later&token=tok-later&deviceTrackingToken=mm-later'),
      recaptchaScoreCookie: { intentId: 'intent-later', score: '0.9' },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      const metadata = sessionMetadata(v) ?? {};
      expect(metadata).to.not.have.property('recaptcha/score');
      expect(metadata).to.deep.equal({
        'maxmind/tracking-token': 'mm-later',
        'recaptcha/login-score': '0.9',
      });
    });
  });

  it('auto-link onto an existing same-email account writes the login key too', () => {
    callService({
      fn: 'processIdpCallback',
      slug: 'google',
      env: { ALLOW_IDP_AUTO_LINK: 'true' },
      seed: { users: [{ id: 'u-1', loginName: 'new@gmail.com', displayName: 'Existing' }] },
      idpIntent: REGISTER_INTENT,
      request: {
        url: CB('id=intent-al&token=tok-al'),
        recaptchaScoreCookie: { intentId: 'intent-al', score: '0.4' },
      },
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/login-score': '0.4' });
    });
  });

  it('unconfigured, an unverifiable cookie is dropped without failing the sign-in', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1&deviceTrackingToken=mm-1'),
      rawCookies: ['idp-recaptcha-intent-1=forged'],
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location ?? '').to.not.include('/error');
      expect(sessionMetadata(v)).to.deep.equal({ 'maxmind/tracking-token': 'mm-1' });
      expect(scoreAudit(v)?.reason).to.equal('invalid');
    });
  });
});

describe('processIdpCallback — reCAPTCHA configured', () => {
  it('a score issued for one intent is not accepted for another', () => {
    configuredAutoCreate({
      url: CB('id=intent-2&token=tok-2'),
      // A good score earned on intent-1, replayed under intent-2's cookie name.
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.9', renameTo: 'intent-2' },
    }).then((v) => {
      expect(v.response?.status, 'sign-in still completes').to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
      expect(scoreAudit(v)?.reason).to.equal('invalid');
    });
  });

  it("another intent's cookie, sent under its own name, is ignored", () => {
    configuredAutoCreate({
      url: CB('id=intent-2&token=tok-2'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.9' },
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
      expect(scoreAudit(v)?.reason).to.equal('absent');
    });
  });

  it('a new account with no cookie gets "0"', () => {
    configuredAutoCreate({ url: CB('id=intent-1&token=tok-1&deviceTrackingToken=mm-1') }).then(
      (v) => {
        expect(v.response?.status, 'sign-in still completes').to.equal(302);
        expect(v.response?.location ?? '').to.not.include('/error');
        expect(sessionMetadata(v)).to.deep.equal({
          'maxmind/tracking-token': 'mm-1',
          'recaptcha/score': '0',
        });
        expect(scoreAudit(v)?.reason).to.equal('absent');
      }
    );
  });

  it('a new account with a forged cookie gets "0"', () => {
    configuredAutoCreate({
      url: CB('id=intent-1&token=tok-1'),
      rawCookies: ['idp-recaptcha-intent-1=forged'],
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
      expect(scoreAudit(v)?.reason).to.equal('invalid');
    });
  });

  it('a new account with an expired score gets "0"', () => {
    configuredAutoCreate({
      url: CB('id=intent-1&token=tok-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: '0.9', ageMs: 31 * 60 * 1000 },
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
      expect(scoreAudit(v)?.reason).to.equal('expired');
    });
  });

  it('a bound "Google gave no score" leaves the key out', () => {
    configuredAutoCreate({
      url: CB('id=intent-1&token=tok-1'),
      recaptchaScoreCookie: { intentId: 'intent-1', score: 'unavailable' },
    }).then((v) => {
      expect(sessionMetadata(v)).to.equal(undefined);
      expect(scoreAudit(v)).to.equal(undefined);
    });
  });

  it('a sign-in of an existing account with no cookie carries no score', () => {
    signInExisting({ url: CB('id=intent-si&token=tok-si') }, true).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.equal(undefined);
    });
  });
});

describe('registerAndLinkIdp — session metadata', () => {
  it('carries both the tracking token and the reCAPTCHA score', () => {
    callService({
      fn: 'registerAndLinkIdp',
      seed: {},
      request: { url: 'https://auth.localtest.me/sso/google/callback' },
      signupInput: {
        email: 'idp@x.test',
        firstName: 'Idp',
        lastName: 'User',
        idpIntentId: 'intent-1',
        idpIntentToken: 'tok-1',
        idpId: 'idp-g',
        idpUserId: 'g-1',
        idpUserName: 'idp@x.test',
        deviceTrackingToken: 'mm-1',
        recaptchaScore: '0.6',
      },
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({
        'maxmind/tracking-token': 'mm-1',
        'recaptcha/score': '0.6',
      });
    });
  });
});

describe('IdP button → callback round trip', () => {
  // The IdP broker appends the intent id + token to the success URL and sends the browser there,
  // carrying whatever cookie the start set.
  const callbackFrom = (start: Verdict, intentId: string) => {
    const urls = start.calls?.startIdpIntent?.[0]?.[1] as { success: string };
    const success = new URL(urls.success);
    success.searchParams.set('id', intentId);
    success.searchParams.set('token', 'tok-1');
    const bound = boundScoreCookie(start);
    return configuredAutoCreate({
      url: `https://auth.localtest.me/sso/google/callback${success.search}`,
      rawCookies: bound ? [bound.raw] : [],
    });
  };

  const signupClick = (recaptchaFetch: Scenario['recaptchaFetch']) =>
    callService({
      fn: 'signupIndexAction',
      env: RECAPTCHA_ENV,
      recaptchaFetch,
      recordCalls: ['startIdpIntent'],
      request: {
        url: 'http://localhost/id/signup',
        form: { intent: 'idp', idpId: 'idp-g', deviceTrackingToken: 'mm-rt', recaptchaToken: 't' },
        csrf: true,
      },
    });

  const GOOD = {
    body: { success: true, score: 0.8, action: 'signup_idp', hostname: 'localhost' },
  };

  it('the score /signup verified at the button is the one the new session gets', () => {
    signupClick(GOOD)
      .then((start) => {
        const bound = boundScoreCookie(start);
        expect(bound?.score).to.equal('0.8');
        return callbackFrom(start, bound?.stateIntentId ?? '');
      })
      .then((v) => {
        expect(sessionMetadata(v)).to.deep.equal({
          'maxmind/tracking-token': 'mm-rt',
          'recaptcha/score': '0.8',
        });
      });
  });

  it("a button's cookie is no good for a different intent", () => {
    signupClick(GOOD)
      .then((start) => callbackFrom(start, 'some-other-intent'))
      .then((v) => {
        expect(sessionMetadata(v)).to.deep.equal({
          'maxmind/tracking-token': 'mm-rt',
          'recaptcha/score': '0',
        });
      });
  });

  it('Google giving no score at the button leaves the key out', () => {
    signupClick({ reject: true })
      .then((start) => {
        const bound = boundScoreCookie(start);
        expect(bound?.score).to.equal('unavailable');
        return callbackFrom(start, bound?.stateIntentId ?? '');
      })
      .then((v) => {
        expect(sessionMetadata(v)).to.deep.equal({ 'maxmind/tracking-token': 'mm-rt' });
      });
  });

  it("domain discovery's server-started IdP leaves a first-time user's score out", () => {
    // allowDomainDiscovery on, and acme.test's org signs in only through its one IdP: /login
    // starts that IdP itself, with no button to score.
    callService({
      fn: 'loginAction',
      env: RECAPTCHA_ENV,
      seed: {
        allowDomainDiscovery: true,
        orgDomains: { 'acme.test': 'org-acme' },
        settingsByOrg: { 'org-acme': { allowPassword: false, allowExternalIdp: true } },
        idps: [{ id: 'idp-acme', name: 'Acme SSO', type: 'OIDC' }],
      },
      recordCalls: ['startIdpIntent'],
      request: {
        url: 'http://localhost:3000/id/login',
        form: { loginName: 'new.hire@acme.test' },
        csrf: true,
      },
    })
      .then((start) => {
        expect(start.calls?.startIdpIntent?.[0]?.[0], 'discovery started the org IdP').to.equal(
          'idp-acme'
        );
        const bound = boundScoreCookie(start);
        expect(bound?.score).to.equal('unavailable');
        expect(bound?.intentId).to.equal(bound?.stateIntentId);
        return callbackFrom(start, bound?.stateIntentId ?? '');
      })
      .then((v) => {
        expect(v.response?.status).to.equal(302);
        expect(sessionMetadata(v), 'not scored "0"').to.equal(undefined);
      });
  });

  it('a start from /sso, which runs no reCAPTCHA, gives a new account "0"', () => {
    callService({
      fn: 'runSsoAction',
      provider: 'singleton',
      env: RECAPTCHA_ENV,
      recordCalls: ['startIdpIntent'],
      request: { url: 'http://localhost/id/sso', form: { intent: 'start', provider: 'google' } },
    })
      .then((start) => {
        expect(boundScoreCookie(start), '/sso sets no score cookie').to.equal(undefined);
        const state = new URL(start.response?.location ?? '').searchParams.get('state');
        return callbackFrom(start, state ?? '');
      })
      .then((v) => {
        expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
      });
  });
});
