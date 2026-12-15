import { tsMs } from '@/modules/auth/session/session';
import type { AuthRequest, Session } from '@/modules/auth/types';

// Local decision shape for the authorize flow. Was imported from login-decision; decoupled
// so login's Decision can become the typed redirect/error union without breaking the
// authorize sentinels ('callback'/'error'/'/signup'/'/accounts'/'/login'). Authorize's own
// migration onto a typed model happens later. Behavior here is unchanged.
interface AuthorizeDecision {
  target: string;
  params?: Record<string, string>;
  error?: string;
}

const ORG_SCOPE = /urn:zitadel:iam:org:id:([0-9]+)/;

export function deriveOrganizationFromScopes(scopes: string[]): string | undefined {
  for (const s of scopes) {
    const m = ORG_SCOPE.exec(s);
    if (m) return m[1];
  }
  return undefined;
}

export interface AuthorizeInput {
  authRequest: AuthRequest;
  hasSessions: boolean;
  validSessionId?: string;
  /**
   * The explicit org derived from the OIDC scope (`urn:zitadel:iam:org:id:<id>`), pre-extracted
   * by the caller (resolveOidc → deriveOrganizationFromScopes). Threaded verbatim into the
   * bootstrap redirect; never overridden with a default-org fallback here. Omitted when the
   * request carries no org-id scope, in which case no `organization=` param is added.
   */
  organization?: string;
}

// target 'callback' means: call createCallback(validSessionId); 'error' carries .error.
export function decideAuthorize({
  authRequest,
  hasSessions,
  validSessionId,
  organization,
}: AuthorizeInput): AuthorizeDecision {
  // The caller passes the explicit scope-derived org (or undefined); thread it verbatim.
  const org = organization;
  const baseParams = org ? { organization: org } : undefined;

  if (authRequest.prompt.includes('create')) return { target: '/signup', params: baseParams };
  // An account picker with nothing to pick is a dead end — its only control is "Add an
  // account". With no sessions, bootstrap straight into the identifier screen instead.
  // Mirrors the SAML no-session branch (authorize.service.ts:391-396), which was already
  // hardened against exactly this. Issue #99: datumctl sends prompt=select_account
  // unconditionally, so a first-time login hit the empty picker.
  if (authRequest.prompt.includes('select_account'))
    return hasSessions
      ? { target: '/accounts', params: baseParams }
      : { target: '/login', params: baseParams };

  if (authRequest.prompt.includes('login')) {
    const params: Record<string, string> = { ...(baseParams ?? {}) };
    if (authRequest.loginHint) {
      params.loginName = authRequest.loginHint;
      params.submit = 'true';
    }
    return { target: '/login', params };
  }

  if (authRequest.prompt.includes('none')) {
    return validSessionId
      ? { target: 'callback', params: { sessionId: validSessionId } }
      : { target: 'error', error: 'NO_ACTIVE_SESSION' };
  }

  // default: reuse a valid session if present, else go collect an identifier
  if (hasSessions && validSessionId)
    return { target: 'callback', params: { sessionId: validSessionId } };
  return { target: '/login', params: baseParams };
}

const SLIDE_SKIP_TOLERANCE_MS = 60 * 60 * 1000;

/**
 * Compute the new idle lifetime (seconds) when reusing a live SSO session.
 * Returns:
 * - `0` when Zitadel's `createdAt` is missing/unparseable (fail-closed) or when the
 *   session has reached/exceeded `maxSeconds` from `createdAt`;
 * - `null` when `expiresAt` is already within the skip tolerance (min of 1h or half the
 *   idle window) of the target expiry, avoiding redundant SetSession RPCs and token rotations;
 * - positive seconds to pass to `updateSession(..., { lifetimeSeconds })`.
 */
export function computeSlidingLifetimeSeconds(
  session: Pick<Session, 'createdAt' | 'expiresAt'>,
  nowMs: number,
  idleSeconds: number,
  maxSeconds: number
): number | null {
  if (!session.createdAt) return 0;
  const createdMs = tsMs(session.createdAt);
  if (!Number.isFinite(createdMs)) return 0;

  const remainingSeconds = Math.floor((createdMs + maxSeconds * 1000 - nowMs) / 1000);
  if (remainingSeconds <= 0) return 0;

  const desiredSeconds = Math.min(idleSeconds, remainingSeconds);
  const toleranceMs = Math.min(SLIDE_SKIP_TOLERANCE_MS, (desiredSeconds * 1000) / 2);
  if (session.expiresAt) {
    const expiresMs = tsMs(session.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs >= nowMs + desiredSeconds * 1000 - toleranceMs) {
      return null;
    }
  }
  return desiredSeconds;
}
