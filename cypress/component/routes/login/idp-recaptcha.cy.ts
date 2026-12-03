// cypress/component/routes/login/idp-recaptcha.cy.ts
//
// /login's IdP buttons can create an account too (the callback's auto-create), so their click is
// scored observe-only under `login_idp` and the score is bound to the new intent in a signed
// cookie. It must never
// change what the action does.
import { callService } from '../../../support/node/call-service';
import { boundScoreCookie } from '../../../support/recaptcha-score-cookie';

const PUBLIC_ORIGIN = 'http://localhost:3000';
const RECAPTCHA_ENV = {
  RECAPTCHA_SITE_KEY: 'test-site-key',
  RECAPTCHA_SECRET_KEY: 'test-secret-key',
  PUBLIC_ORIGIN,
  RECAPTCHA_MIN_SCORE: '0.5',
  RECAPTCHA_ENFORCE_SCORE: 'true',
};

const login = (form: Record<string, string>, recaptchaFetch: object) =>
  callService({
    fn: 'loginAction',
    provider: 'singleton',
    env: RECAPTCHA_ENV,
    recaptchaFetch: recaptchaFetch as never,
    recordCalls: ['startIdpIntent'],
    request: { url: `${PUBLIC_ORIGIN}/id/login`, form, csrf: true },
  });

describe('login action — IdP button reCAPTCHA score (observe-only)', () => {
  it('scores the click as login_idp and binds the score to the new intent', () => {
    login(
      { intent: 'idp', idpId: 'idp-g', recaptchaToken: 'tok' },
      { body: { success: true, score: 0.2, action: 'login_idp', hostname: 'localhost' } }
    ).then((v) => {
      expect(v.response?.status, 'a low score under enforcement still redirects').to.equal(302);
      const scored = v.audit.find((a) => a.event === 'signup_recaptcha_scored');
      expect(scored?.action).to.equal('login_idp');
      expect(scored?.decision).to.equal('pass');
      const bound = boundScoreCookie(v);
      expect(bound?.score).to.equal('0.2');
      expect(bound?.intentId).to.equal(bound?.stateIntentId);
    });
  });

  it('a missing token still redirects, scored "0"', () => {
    login({ intent: 'idp', idpId: 'idp-g' }, { body: { success: false } }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(boundScoreCookie(v)?.score).to.equal('0');
    });
  });
});
