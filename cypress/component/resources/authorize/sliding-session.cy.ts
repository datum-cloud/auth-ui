import { callService, type AuditEvent } from '../../../support/node/call-service';
import { computeSlidingLifetimeSeconds } from '@/resources/authorize/authorize-decision';

const DAY_S = 24 * 60 * 60;
const HOUR_S = 60 * 60;
const IDLE_S = 7 * DAY_S;
const MAX_S = 30 * DAY_S;

const authRequestsSeed = (rotateSessionTokens = true) => ({
  rotateSessionTokens,
  authRequests: {
    req1: { id: 'req1', clientId: 'client1', scopes: [], prompt: [] },
    req2: { id: 'req2', clientId: 'client2', scopes: [], prompt: [] },
  },
});

describe('computeSlidingLifetimeSeconds', () => {
  const createdAt = '2026-11-01T00:00:00.000Z';
  const createdMs = Date.parse(createdAt);

  it('extends by idleSeconds when more than 1 hour short of target expiry', () => {
    const nowMs = createdMs + 3 * DAY_S * 1000;
    const expiresAt = new Date(createdMs + 7 * DAY_S * 1000).toISOString();
    expect(computeSlidingLifetimeSeconds({ createdAt, expiresAt }, nowMs, IDLE_S, MAX_S)).to.equal(
      IDLE_S
    );
  });

  it('returns null when expiresAt is already within 1 hour of the desired expiry', () => {
    const nowMs = createdMs + 10_000;
    const expiresAt = new Date(nowMs + IDLE_S * 1000 - 30 * 60 * 1000).toISOString();
    expect(computeSlidingLifetimeSeconds({ createdAt, expiresAt }, nowMs, IDLE_S, MAX_S)).to.equal(
      null
    );
  });

  it('clamps the extended lifetime to the remaining time before the absolute cap', () => {
    const nowMs = createdMs + 28 * DAY_S * 1000;
    const expiresAt = new Date(nowMs + DAY_S * 1000).toISOString();
    expect(computeSlidingLifetimeSeconds({ createdAt, expiresAt }, nowMs, IDLE_S, MAX_S)).to.equal(
      2 * DAY_S
    );
  });

  it('returns 0 once Zitadel createdAt is past the absolute cap', () => {
    const nowMs = createdMs + 30 * DAY_S * 1000 + 1000;
    const expiresAt = new Date(nowMs + DAY_S * 1000).toISOString();
    expect(computeSlidingLifetimeSeconds({ createdAt, expiresAt }, nowMs, IDLE_S, MAX_S)).to.equal(
      0
    );
  });

  it('returns 0 (fail-closed) when Zitadel createdAt is missing', () => {
    const nowMs = createdMs + DAY_S * 1000;
    const expiresAt = new Date(nowMs + DAY_S * 1000).toISOString();
    expect(
      computeSlidingLifetimeSeconds({ createdAt: undefined, expiresAt }, nowMs, IDLE_S, MAX_S)
    ).to.equal(0);
  });
});

describe('resolveAuthorize — sliding SSO session', () => {
  const SESSION = { id: 'sess-slide-1', token: 'tok-1' };
  const FIXED_NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');

  it('rewrites the sessions cookie with the rotated token and new expirationTs on extension', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: [
          {
            ...SESSION,
            loginName: 'staff@datum.net',
            creationTs: createdAt,
            expirationTs: expiresAt,
            changeTs: createdAt,
          },
        ],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('client.acme.test/callback');
      const entries = v.response?.cookieEntries ?? [];
      expect(entries).to.have.length(1);
      expect(entries[0].id).to.equal(SESSION.id);
      expect(entries[0].token).to.not.equal(SESSION.token);
      expect(Date.parse(entries[0].expirationTs ?? '')).to.be.greaterThan(Date.parse(expiresAt));
    });
  });

  it('keeps the extended cookie instead of pruning when the callback fails right after a slide', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      callbackResults: { [SESSION.id]: { mode: 'throw', code: 'FAILED_PRECONDITION' } },
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('/error?code=signin_failed');
      const entries = v.response?.cookieEntries ?? [];
      expect(entries).to.have.length(1);
      expect(entries[0].id).to.equal(SESSION.id);
      expect(entries[0].token).to.not.equal(SESSION.token);
      expect(v.audit.some((e: AuditEvent) => e.event === 'session_stale')).to.equal(false);
    });
  });

  it('redirects to /login and prunes the session when Zitadel createdAt exceeds the 30d cap', () => {
    const nowMs = FIXED_NOW_MS;
    const expiredCreatedAt = new Date(nowMs - (MAX_S + HOUR_S) * 1000).toISOString();
    const stillFutureExpiresAt = new Date(nowMs + DAY_S * 1000).toISOString();
    const recentCookieCreationTs = new Date(nowMs - DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      liveSessions: [
        {
          ...SESSION,
          createdAt: expiredCreatedAt,
          expiresAt: stillFutureExpiresAt,
          factorKinds: ['password'],
        },
      ],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: [
          {
            ...SESSION,
            loginName: 'staff@datum.net',
            creationTs: recentCookieCreationTs,
            expirationTs: stillFutureExpiresAt,
            changeTs: recentCookieCreationTs,
          },
        ],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('/login');
      expect(v.response?.cookieEntries).to.deep.equal([]);
      expect(v.audit.some((e: AuditEvent) => e.event === 'session_stale')).to.equal(true);
    });
  });

  it('falls back to createCallback when updateSession fails transiently', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      failUpdateSession: 'UNAVAILABLE',
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('client.acme.test/callback');
      expect(
        v.audit.some((e: AuditEvent) => e.event === 'session_slide' && e.outcome === 'failure')
      ).to.equal(true);
    });
  });

  it('preserves the rotated Set-Cookie when createCallback fails after sliding', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      callbackResults: { [SESSION.id]: { mode: 'throw', code: 'UNAVAILABLE' } },
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('/error?code=signin_failed');
      const entries = v.response?.cookieEntries ?? [];
      expect(entries).to.have.length(1);
      expect(entries[0].token).to.not.equal(SESSION.token);
    });
  });

  it('does not clobber the cookie or log out when two tabs race on the same T1 cookie', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();
    const cookie = [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }];

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: cookie,
      },
      concurrentAuthorizeRequest: {
        url: 'http://localhost/id/authorize?authRequest=req2',
        sessions: cookie,
      },
    }).then((v) => {
      const responses = [v.response, v.outcome?.secondResponse];
      const winner = responses.find((r) =>
        (r?.location ?? '').includes('client.acme.test/callback')
      );
      const retried = responses.find((r) => (r?.location ?? '').includes('slideRetry=1'));

      // Exactly one tab wins the slide, completes the callback, and writes the rotated T2 cookie.
      expect(winner, 'winning tab response').to.exist;
      expect(winner?.status).to.equal(302);
      expect(winner?.cookieEntries?.[0]?.token).to.not.equal(SESSION.token);

      // Losing tab sees NOT_FOUND on T1 slide and redirects back once without Set-Cookie.
      expect(retried, 'losing tab response').to.exist;
      expect(retried?.status).to.equal(302);
      expect(retried?.location).to.match(/^\/authorize\?authRequest=req[12]&slideRetry=1$/);
      expect(retried?.cookieEntries ?? null).to.equal(null);
      expect(retried?.setCookie ?? null).to.equal(null);
    });
  });

  it('re-prompts /login without Set-Cookie when the slideRetry hop still carries the rotated-away T1', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    // Zitadel already holds T2 (the winning tab rotated it); the browser followed the retry
    // redirect before the winner's Set-Cookie landed, so it still presents T1.
    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      liveSessions: [
        { id: SESSION.id, token: 'tok-1-r1', createdAt, expiresAt, factorKinds: ['password'] },
      ],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1&slideRetry=1',
        sessions: [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('/login');
      // No prune: writing the cookie here could overwrite the winner's T2 cookie.
      expect(v.response?.setCookie ?? null).to.equal(null);
    });
  });

  it('re-prompts /login without Set-Cookie when the slide is rejected again on the slideRetry hop', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      failUpdateSession: 'PERMISSION_DENIED',
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1&slideRetry=1',
        sessions: [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.include('/login');
      expect(v.response?.location).to.not.include('slideRetry');
      expect(v.response?.setCookie ?? null).to.equal(null);
    });
  });

  it('redirects once with slideRetry=1 when the first slide is rejected as dead', () => {
    const nowMs = FIXED_NOW_MS;
    const createdAt = new Date(nowMs - 2 * DAY_S * 1000).toISOString();
    const expiresAt = new Date(nowMs + 5 * DAY_S * 1000).toISOString();

    callService({
      fn: 'resolveAuthorize',
      provider: 'fresh',
      nowMs,
      seed: authRequestsSeed(true),
      failUpdateSession: 'PERMISSION_DENIED',
      liveSessions: [{ ...SESSION, createdAt, expiresAt, factorKinds: ['password'] }],
      request: {
        url: 'http://localhost/id/authorize?authRequest=req1',
        sessions: [{ ...SESSION, loginName: 'staff@datum.net', expirationTs: expiresAt }],
      },
    }).then((v) => {
      expect(v.response?.status).to.equal(302);
      expect(v.response?.location).to.equal('/authorize?authRequest=req1&slideRetry=1');
      expect(v.response?.setCookie ?? null).to.equal(null);
    });
  });
});
