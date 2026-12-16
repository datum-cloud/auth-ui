// app/resources/authorize/leftover-sessions.ts
//
// A sign-in can leave a second Zitadel session behind. The login page arms a passkey by creating a
// session bound to the hinted account, and the identifier step creates one before the user picks
// a method. When the user then signs in another way, that session is never used, yet it keeps the
// device's browser and IP, so the portal's Active Sessions page lists it as a second device for
// 12 hours. Once a callback succeeds, end those sessions here.
import type { AuthProvider } from '@/modules/auth/auth-provider';
import { removeSession, type SessionEntry } from '@/modules/auth/session/session';
import type { Factors } from '@/modules/auth/types';
import { logAuthEvent } from '@/server/observability';

/** True when no check on the session was ever verified (the armed or identifier-only state). */
function hasNoVerifiedFactor(factors: Factors): boolean {
  return Object.values(factors).every((f) => !f?.verifiedAt);
}

/**
 * Which cookie entries may be ended once `finished` completes a sign-in.
 *
 * Only a candidate here is looked up at Zitadel, and only one with no verified factor is ended,
 * so this decides the reach of the cleanup, not its safety on verified sessions.
 */
function isLeftoverCandidate(candidate: SessionEntry, finished: SessionEntry): boolean {
  // Same account only: another account's half-finished sign-in in a second tab must survive.
  // The organization is not compared: the passkey arm stores no org on a bare sign-in, while the
  // session that finishes may carry one.
  return candidate.loginName.toLowerCase() === finished.loginName.toLowerCase();
}

/**
 * End the unverified sessions `finished` leaves behind. Returns the pruned cookie list, or null
 * when nothing changed so the caller writes no cookie. Never throws: a failed lookup keeps the
 * entry, and a refused delete still drops it from the cookie (Zitadel expires it on its own).
 */
export async function endLeftoverSessions(
  provider: AuthProvider,
  list: SessionEntry[],
  finished: SessionEntry,
  requestId: string
): Promise<SessionEntry[] | null> {
  const candidates = list.filter((s) => s.id !== finished.id && isLeftoverCandidate(s, finished));
  let kept = list;
  for (const candidate of candidates) {
    const session = await provider.getSession(candidate.id, candidate.token).catch(() => null);
    if (!session || !hasNoVerifiedFactor(session.factors)) continue;
    try {
      await provider.deleteSession(candidate.id, candidate.token);
      logAuthEvent('session_leftover_end', 'success', { requestId, sessionId: candidate.id });
    } catch {
      logAuthEvent('session_leftover_end', 'failure', { requestId, sessionId: candidate.id });
    }
    kept = removeSession(kept, candidate.id);
  }
  return kept === list ? null : kept;
}
