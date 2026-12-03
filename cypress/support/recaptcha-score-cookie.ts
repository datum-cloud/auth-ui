// cypress/support/recaptcha-score-cookie.ts
//
// Reads the reCAPTCHA score cookie an IdP button start set (signed-recaptcha-score.ts) out of a
// serialized response, for start-side assertions. It only DECODES the value; the callback specs
// are what prove the signature and the intent binding hold.
type WithResponse = {
  response?: { setCookies?: string[]; location?: string | null } | null;
};

export type BoundScoreCookie = {
  /** The cookie's full `name=value`, to send on to the callback. */
  raw: string;
  /** The intent the cookie is named for. */
  cookieIntentId: string;
  /** The OAuth `state` (the intent id) on the redirect to the IdP. */
  stateIntentId: string | null;
  score: string;
  intentId: string;
};

export function boundScoreCookie(v: WithResponse): BoundScoreCookie | undefined {
  const setCookie = (v.response?.setCookies ?? []).find((c) => c.startsWith('idp-recaptcha-'));
  if (!setCookie) return undefined;
  const raw = setCookie.split(';')[0];
  const eq = raw.indexOf('=');
  const signed = decodeURIComponent(raw.slice(eq + 1));
  const encoded = signed.slice(0, signed.lastIndexOf('.'));
  const value = JSON.parse(decodeURIComponent(escape(atob(encoded)))) as {
    score: string;
    intentId: string;
  };
  return {
    raw,
    cookieIntentId: raw.slice('idp-recaptcha-'.length, eq),
    stateIntentId: v.response?.location
      ? new URL(v.response.location).searchParams.get('state')
      : null,
    score: value.score,
    intentId: value.intentId,
  };
}
