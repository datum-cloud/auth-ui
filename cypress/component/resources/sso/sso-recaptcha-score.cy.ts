// cypress/component/resources/sso/sso-recaptcha-score.cy.ts
//
// The IdP button's reCAPTCHA score crosses the IdP round trip in a SIGNED, expiring param
// (signed-recaptcha-score.ts) and lands in the new session's `recaptcha/score` metadata, next to
// `maxmind/tracking-token`. Anything the callback cannot authenticate is dropped — the session
// just goes without the key — and never fails the sign-in.
//
// Node-bound: the signature is an HMAC over SESSION_SECRET (node:crypto), and the callback emits
// real audit.
import { callService, type Scenario, type Verdict } from '../../../support/node/call-service';

const REGISTER_INTENT: Scenario['idpIntent'] = {
  userId: null,
  information: { idpId: 'idp-g', idpUserId: 'g-1', idpUserName: 'new@gmail.com' },
  draft: { email: 'new@gmail.com', firstName: 'New', lastName: 'User', emailVerified: true },
};

const CB = (query: string) => `https://auth.localtest.me/sso/google/callback?${query}`;

const sessionMetadata = (v: Verdict) =>
  (v.inspect?.lastCreateSessionOpts as { metadata?: Record<string, string> } | null)?.metadata;

const scoreAudit = (v: Verdict) => v.audit.find((a) => a.event === 'idp_recaptcha_score');

const autoCreate = (request: Scenario['request']) =>
  callService({
    fn: 'processIdpCallback',
    slug: 'google',
    seed: {},
    idpIntent: REGISTER_INTENT,
    request,
    inspect: { lastCreateSessionOpts: true },
  });

describe('processIdpCallback — signed reCAPTCHA score', () => {
  it('auto-create writes the signed score and the tracking token into the new session', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1&deviceTrackingToken=mm-1'),
      signRecaptchaScore: { score: '0.9' },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({
        'maxmind/tracking-token': 'mm-1',
        'recaptcha/score': '0.9',
      });
      expect(scoreAudit(v), 'a good signature is not a failure').to.equal(undefined);
    });
  });

  it('writes an invalid-token "0" score just the same', () => {
    autoCreate({ url: CB('id=intent-1&token=tok-1'), signRecaptchaScore: { score: '0' } }).then(
      (v) => {
        expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0' });
      }
    );
  });

  it('drops a score whose signature was lifted onto a different value', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1&deviceTrackingToken=mm-1'),
      signRecaptchaScore: { score: '0.1' },
      tamperRecaptchaScore: '0.9',
    }).then((v) => {
      expect(v.response?.status, 'sign-in still completes').to.equal(302);
      expect(v.response?.location ?? '').to.not.include('/sso/google/error');
      expect(sessionMetadata(v)).to.deep.equal({ 'maxmind/tracking-token': 'mm-1' });
      expect(scoreAudit(v)?.reason).to.equal('invalid_signature');
    });
  });

  it('drops a bare, unsigned score', () => {
    autoCreate({ url: CB('id=intent-1&token=tok-1&recaptchaScore=0.9&recaptchaScoreAt=1') }).then(
      (v) => {
        expect(v.response?.status).to.equal(302);
        expect(sessionMetadata(v)).to.equal(undefined);
        expect(scoreAudit(v)?.outcome).to.equal('failure');
      }
    );
  });

  it('drops a malformed score without failing the sign-in', () => {
    autoCreate({
      url: CB(
        `id=intent-1&token=tok-1&recaptchaScore=${'9'.repeat(200)}&recaptchaScoreAt=x&recaptchaScoreSig=${'a'.repeat(300)}`
      ),
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location ?? '').to.not.include('/error');
      expect(sessionMetadata(v)).to.equal(undefined);
      expect(scoreAudit(v)?.reason).to.equal('malformed');
    });
  });

  it('drops a score older than 30 minutes', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1'),
      signRecaptchaScore: { score: '0.9', ageMs: 31 * 60 * 1000 },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.equal(undefined);
      expect(scoreAudit(v)?.reason).to.equal('expired');
    });
  });

  it('keeps a score that is 29 minutes old', () => {
    autoCreate({
      url: CB('id=intent-1&token=tok-1'),
      signRecaptchaScore: { score: '0.3', ageMs: 29 * 60 * 1000 },
    }).then((v) => {
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0.3' });
    });
  });

  it('sign-in of an existing, linked user carries the score too', () => {
    callService({
      fn: 'processIdpCallback',
      slug: 'google',
      seed: { users: [{ id: 'u-1', loginName: 'linked@idp.test', displayName: 'Linked' }] },
      idpIntent: {
        userId: 'u-1',
        information: { idpId: 'idp-g', idpUserId: 'g-linked', idpUserName: 'linked@idp.test' },
        draft: null,
      },
      request: { url: CB('id=intent-si&token=tok-si'), signRecaptchaScore: { score: '0.7' } },
      inspect: { lastCreateSessionOpts: true },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(sessionMetadata(v)).to.deep.equal({ 'recaptcha/score': '0.7' });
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
  const RECAPTCHA_ENV = {
    RECAPTCHA_SITE_KEY: 'test-site-key',
    RECAPTCHA_SECRET_KEY: 'test-secret-key',
    PUBLIC_ORIGIN: 'http://localhost:3000',
  };

  it('the score /signup verified at the button is the one the new session gets', () => {
    callService({
      fn: 'signupIndexAction',
      env: RECAPTCHA_ENV,
      recaptchaFetch: {
        body: { success: true, score: 0.8, action: 'signup_idp', hostname: 'localhost' },
      },
      recordCalls: ['startIdpIntent'],
      request: {
        url: 'http://localhost/id/signup',
        form: { intent: 'idp', idpId: 'idp-g', deviceTrackingToken: 'mm-rt', recaptchaToken: 't' },
        csrf: true,
      },
    })
      .then((start) => {
        const urls = start.calls?.startIdpIntent?.[0]?.[1] as { success: string };
        const success = new URL(urls.success);
        expect(success.searchParams.get('recaptchaScore')).to.equal('0.8');
        expect(success.searchParams.get('recaptchaScoreSig')).to.be.a('string').and.not.be.empty;
        // The IdP broker appends the intent id + token and sends the browser to this URL.
        success.searchParams.set('id', 'intent-1');
        success.searchParams.set('token', 'tok-1');
        return autoCreate({
          url: `https://auth.localtest.me/sso/google/callback${success.search}`,
        });
      })
      .then((v) => {
        expect(sessionMetadata(v)).to.deep.equal({
          'maxmind/tracking-token': 'mm-rt',
          'recaptcha/score': '0.8',
        });
      });
  });
});
