// cypress/component/resources/authorize/leftover-sessions.cy.ts
//
// Finishing a sign-in ends the sessions this browser started for the same account but never
// verified: the one the login page arms for a passkey, or the one the identifier step creates
// before the user picks Google instead. Sessions that passed any check stay.
import { callService, type AuditEvent } from '../../../support/node/call-service';

const ALICE = 'alice@acme.test';
const ARMED = { id: 'sess-armed', token: 'tok-armed' };
const GOOGLE = { id: 'sess-google', token: 'tok-google' };

function authRequestSeed() {
  return { authRequests: { req1: { id: 'req1', clientId: 'client1', scopes: [], prompt: [] } } };
}

function cookie(...entries: Array<{ id: string; token: string; loginName?: string }>) {
  return entries.map((e) => ({ loginName: ALICE, ...e }));
}

function finishWithGoogle(
  liveSessions: Array<{ id: string; token: string; factorKinds: string[] }>,
  sessions: Array<{ id: string; token: string; loginName?: string }>,
  extra: Record<string, unknown> = {}
) {
  return callService({
    fn: 'resolveAuthorize',
    provider: 'fresh',
    seed: authRequestSeed(),
    liveSessions,
    request: {
      url: `http://localhost/id/authorize?authRequest=req1&sessionId=${GOOGLE.id}`,
      sessions: cookie(...sessions),
    },
    ...extra,
  } as Parameters<typeof callService>[0]);
}

function callbackSucceeded(audit: AuditEvent[]): boolean {
  return audit.some(
    (e) => e.event === 'oidc_callback' && e.outcome === 'success' && e.sessionId === GOOGLE.id
  );
}

function leftoverEnds(audit: AuditEvent[]): AuditEvent[] {
  return audit.filter((e) => e.event === 'session_leftover_end');
}

describe('/authorize — ending unverified sessions left by the same sign-in', () => {
  it('ends the armed passkey session once the Google sign-in finishes', () => {
    finishWithGoogle(
      [
        { ...ARMED, factorKinds: [] },
        { ...GOOGLE, factorKinds: ['idpIntent'] },
      ],
      [ARMED, GOOGLE]
    ).then((v) => {
      expect(callbackSucceeded(v.audit)).to.equal(true);
      expect((v.response?.cookieEntries ?? []).map((e: { id: string }) => e.id)).to.deep.equal([
        GOOGLE.id,
      ]);
      const ended = leftoverEnds(v.audit);
      expect(ended.map((e) => [e.outcome, e.sessionId])).to.deep.equal([['success', ARMED.id]]);
    });
  });

  it('keeps an older session of the same account that passed a check', () => {
    const OLD = { id: 'sess-old', token: 'tok-old' };
    finishWithGoogle(
      [
        { ...OLD, factorKinds: ['password'] },
        { ...GOOGLE, factorKinds: ['idpIntent'] },
      ],
      [OLD, GOOGLE]
    ).then((v) => {
      expect(callbackSucceeded(v.audit)).to.equal(true);
      expect(v.response?.cookieEntries ?? null).to.equal(null);
      expect(leftoverEnds(v.audit)).to.have.length(0);
    });
  });

  it('keeps a signup session that verified only its email code', () => {
    const SIGNUP = { id: 'sess-signup', token: 'tok-signup' };
    finishWithGoogle(
      [
        { ...SIGNUP, factorKinds: ['otpEmail'] },
        { ...GOOGLE, factorKinds: ['idpIntent'] },
      ],
      [SIGNUP, GOOGLE]
    ).then((v) => {
      expect(callbackSucceeded(v.audit)).to.equal(true);
      expect(v.response?.cookieEntries ?? null).to.equal(null);
      expect(leftoverEnds(v.audit)).to.have.length(0);
    });
  });

  it("keeps another account's unverified session, which may be mid-sign-in in another tab", () => {
    const BOB = { id: 'sess-bob', token: 'tok-bob', loginName: 'bob@acme.test' };
    finishWithGoogle(
      [
        { id: BOB.id, token: BOB.token, factorKinds: [] },
        { ...GOOGLE, factorKinds: ['idpIntent'] },
      ],
      [BOB, GOOGLE]
    ).then((v) => {
      expect(callbackSucceeded(v.audit)).to.equal(true);
      expect(v.response?.cookieEntries ?? null).to.equal(null);
      expect(leftoverEnds(v.audit)).to.have.length(0);
    });
  });

  it('matches the account case-insensitively', () => {
    finishWithGoogle(
      [
        { ...ARMED, factorKinds: [] },
        { ...GOOGLE, factorKinds: ['idpIntent'] },
      ],
      [{ ...ARMED, loginName: 'Alice@Acme.test' }, GOOGLE]
    ).then((v) => {
      expect(leftoverEnds(v.audit).map((e) => e.sessionId)).to.deep.equal([ARMED.id]);
    });
  });

  it('still drops the armed session from the cookie when Zitadel refuses the delete', () => {
    finishWithGoogle(
      [
        { ...ARMED, factorKinds: [] },
        { ...GOOGLE, factorKinds: ['idpIntent'] },
      ],
      [ARMED, GOOGLE],
      { failDeleteSession: true }
    ).then((v) => {
      expect(callbackSucceeded(v.audit)).to.equal(true);
      expect((v.response?.cookieEntries ?? []).map((e: { id: string }) => e.id)).to.deep.equal([
        GOOGLE.id,
      ]);
      const ended = leftoverEnds(v.audit);
      expect(ended.map((e) => [e.outcome, e.sessionId])).to.deep.equal([['failure', ARMED.id]]);
    });
  });
});
