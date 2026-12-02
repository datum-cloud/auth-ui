import { useCallback, useEffect } from 'react';

const MINT_TIMEOUT_MS = 5_000;
const SCRIPT_POLL_MS = 100;

/** Resolves after `ms`, or to `value` if given. */
function after<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => {
    window.setTimeout(() => resolve(value), Math.max(0, ms));
  });
}

/**
 * Waits, until `deadline`, for the script to define window.grecaptcha and for its ready()
 * callback. A click can come before the script has loaded, and minting then would send no
 * token: the server rejects that on enforced forms and scores it "0" on the observe-only
 * IdP buttons, so a quick human would look like a bot.
 */
async function recaptchaWhenReady(
  deadline: number
): Promise<NonNullable<Window['grecaptcha']> | undefined> {
  while (!window.grecaptcha) {
    if (Date.now() >= deadline) return undefined;
    await after(SCRIPT_POLL_MS, undefined);
  }
  const grecaptcha = window.grecaptcha;
  if (typeof grecaptcha.ready === 'function') {
    const ready = await Promise.race([
      new Promise<boolean>((resolve) => grecaptcha.ready?.(() => resolve(true))),
      after(deadline - Date.now(), false),
    ]);
    if (!ready) return undefined;
  }
  return grecaptcha;
}

/**
 * Loads reCAPTCHA v3's script and returns a submit-time token minter.
 *
 * No-op when `siteKey` is empty, so an unconfigured deployment ships no script.
 * The minter never throws and never hangs: it waits for the script to load and report
 * ready, then for execute(), all within one MINT_TIMEOUT_MS budget, and resolves to
 * undefined if any of that fails or runs out of time, letting the submit proceed
 * without a token.
 *
 * Mint at submit, never on mount — tokens expire in ~2 minutes. Callers pass their own
 * action name and must not share one between forms, or the server rejects the token as
 * an action mismatch.
 */
export function useRecaptcha(siteKey: string): (action: string) => Promise<string | undefined> {
  useEffect(() => {
    if (!siteKey) return;
    const script = document.createElement('script');
    script.src = `https://www.google.com/recaptcha/api.js?render=${siteKey}`;
    script.async = true;
    document.head.appendChild(script);
    return () => script.remove();
  }, [siteKey]);

  return useCallback(
    async (action: string): Promise<string | undefined> => {
      if (!siteKey) return undefined;
      const deadline = Date.now() + MINT_TIMEOUT_MS;
      try {
        const grecaptcha = await recaptchaWhenReady(deadline);
        if (!grecaptcha) return undefined;
        return await Promise.race<string | undefined>([
          grecaptcha.execute(siteKey, { action }),
          after(deadline - Date.now(), undefined),
        ]);
      } catch {
        return undefined;
      }
    },
    [siteKey]
  );
}
