// cypress/component/resources/device/device.service.cy.ts
//
// cy.task node-spec port of app/resources/device/__tests__/device.service.test.ts. The decision
// action reads a signed `sessions` cookie to gate authorize on a live session, so it is node-bound.
// Each cy.task call is its own fresh Node process, so the rich singleton seed (dev-1 / dev-deny /
// dev-authorize / WDJB-MJHT) is clean per case — no cross-test state bleed.
import { callService } from '../../../support/node/call-service';

describe('lookupDeviceCode (/device action)', () => {
  it('valid user code → redirect to /device/authorize with requestId and user_code', () => {
    callService({
      fn: 'lookupDeviceCode',
      provider: 'singleton',
      request: { url: 'http://localhost/id/device', form: { userCode: 'WDJB-MJHT' } },
    }).then((v) => {
      const o = v.outcome as { kind: string; location?: string };
      expect(o.kind).to.equal('redirect');
      expect(o.location).to.include('/device/authorize');
      expect(o.location).to.include('requestId=device_WDJB-MJHT');
      expect(o.location).to.include('user_code=WDJB-MJHT');
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location ?? '').to.include('/device/authorize');
    });
  });
});

describe('resolveDeviceDecision (/device/authorize action)', () => {
  it('authorize WITHOUT a session → redirect to /login with requestId', () => {
    callService({
      fn: 'resolveDeviceDecision',
      provider: 'singleton',
      request: {
        url: 'http://localhost/id/device/authorize',
        form: { decision: 'authorize', deviceAuthId: 'dev-1', requestId: 'device_WDJB-MJHT' },
      },
    }).then((v) => {
      const o = v.outcome as { kind: string };
      expect(o.kind).to.equal('redirect');
      expect(v.response?.status).to.equal(302);
      const loc = v.response?.location ?? '';
      expect(loc).to.include('/login');
      expect(loc).to.include('requestId=device_WDJB-MJHT');
    });
  });

  it('authorize with a session holding no primary factor (otpEmail-only signup session) → /login, device not approved', () => {
    callService({
      fn: 'resolveDeviceDecision',
      provider: 'singleton',
      liveSessions: [{ id: 'sess-signup', token: 'tok-signup', factorKinds: ['otpEmail'] }],
      request: {
        url: 'http://localhost/id/device/authorize',
        sessions: [{ id: 'sess-signup', token: 'tok-signup', loginName: 'new@acme.test' }],
        form: { decision: 'authorize', deviceAuthId: 'dev-1', requestId: 'device_WDJB-MJHT' },
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      const loc = v.response?.location ?? '';
      expect(loc).to.include('/login');
      expect(loc).to.include('requestId=device_WDJB-MJHT');
      expect(loc).to.not.include('/device/complete');
      expect(v.audit.some((e) => e.event === 'session_incomplete')).to.equal(true);
    });
  });

  it('authorize with a live, unexpired session → /device/complete', () => {
    callService({
      fn: 'resolveDeviceDecision',
      provider: 'singleton',
      liveSessions: [{ id: 'sess-live', token: 'tok-live' }],
      request: {
        url: 'http://localhost/id/device/authorize',
        sessions: [{ id: 'sess-live', token: 'tok-live', loginName: 'user@acme.test' }],
        form: { decision: 'authorize', deviceAuthId: 'dev-1', requestId: 'device_WDJB-MJHT' },
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location ?? '').to.include('/device/complete');
    });
  });

  it('authorize with only a cookie entry past its expiry → /login, device not approved', () => {
    callService({
      fn: 'resolveDeviceDecision',
      provider: 'singleton',
      liveSessions: [{ id: 'sess-old', token: 'tok-old' }],
      request: {
        url: 'http://localhost/id/device/authorize',
        sessions: [
          {
            id: 'sess-old',
            token: 'tok-old',
            loginName: 'user@acme.test',
            expirationTs: '2020-01-01T00:00:00.000Z',
          },
        ],
        form: { decision: 'authorize', deviceAuthId: 'dev-1', requestId: 'device_WDJB-MJHT' },
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      const loc = v.response?.location ?? '';
      expect(loc).to.include('/login');
      expect(loc).to.include('requestId=device_WDJB-MJHT');
      expect(loc).to.not.include('/device/complete');
    });
  });

  it('authorize with a session the provider has expired → /login, not a provider_error 502', () => {
    callService({
      fn: 'resolveDeviceDecision',
      provider: 'singleton',
      liveSessions: [
        { id: 'sess-expired', token: 'tok-expired', expiresAt: '2020-01-01T00:00:00.000Z' },
      ],
      request: {
        url: 'http://localhost/id/device/authorize',
        sessions: [{ id: 'sess-expired', token: 'tok-expired', loginName: 'user@acme.test' }],
        form: { decision: 'authorize', deviceAuthId: 'dev-1', requestId: 'device_WDJB-MJHT' },
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      const loc = v.response?.location ?? '';
      expect(loc).to.include('/login');
      expect(loc).to.include('requestId=device_WDJB-MJHT');
      expect(loc).to.not.include('/device/complete');
      expect(v.audit.some((e) => e.event === 'session_incomplete')).to.equal(true);
    });
  });
});
