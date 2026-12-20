import { isCallbackPath, OidcError, sso } from "./index.ts";

const SILENT_KEY = "flowgate:admin:oidc:silent-tried";

export type AuthPhase =
  | { kind: "working" }
  | { kind: "login"; message: string | null; ended: boolean }
  | { kind: "ready" };

const flag = {
  get: () => {
    try {
      return sessionStorage.getItem(SILENT_KEY) === "1";
    } catch {
      return false;
    }
  },
  set: (v: boolean) => {
    try {
      if (v) sessionStorage.setItem(SILENT_KEY, "1");
      else sessionStorage.removeItem(SILENT_KEY);
    } catch {
      // ignore
    }
  },
};

let callback: Promise<AuthPhase> | null = null;

/** Runs once per page load (the authorization code is single-use, even across remounts). */
function handleCallbackOnce(): Promise<AuthPhase> {
  callback ??= (async (): Promise<AuthPhase> => {
    if (!sso) return { kind: "login", message: null, ended: false };
    try {
      const returnTo = await sso.handleCallback(location.search);
      flag.set(false);
      history.replaceState(null, "", `/${returnTo.startsWith("#") ? returnTo : "#/"}`);
      return { kind: "ready" };
    } catch (e) {
      history.replaceState(null, "", "/#/");
      if (e instanceof OidcError && e.needsInteraction) {
        return { kind: "login", message: null, ended: true };
      }
      return { kind: "login", message: e instanceof Error ? e.message : String(e), ended: false };
    }
  })();
  return callback;
}

/**
 * Decides what to show at start-up with SSO configured:
 * callback page → finish the code exchange; signed in → ready; otherwise one silent re-login
 * attempt (`prompt=none`), and if that already failed in this tab, the login page.
 */
export async function startAuth(hasDevToken: boolean): Promise<AuthPhase> {
  if (!sso) return hasDevToken ? { kind: "ready" } : { kind: "login", message: null, ended: false };
  if (isCallbackPath()) return handleCallbackOnce();
  if (sso.signedIn || hasDevToken) return { kind: "ready" };
  if (flag.get()) return { kind: "login", message: null, ended: false };
  return silentLogin();
}

async function silentLogin(): Promise<AuthPhase> {
  if (!sso) return { kind: "login", message: null, ended: false };
  flag.set(true);
  try {
    await sso.login({ silent: true, returnTo: location.hash || "#/" });
    return { kind: "working" }; // the page is navigating away
  } catch (e) {
    return { kind: "login", message: e instanceof Error ? e.message : String(e), ended: false };
  }
}

/** The login button: interactive login, back to where the person was. */
export async function interactiveLogin(): Promise<string | null> {
  if (!sso) return null;
  flag.set(false);
  try {
    await sso.login({ returnTo: location.hash || "#/" });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** A 401 from the API: try one silent re-login, else show the login page. */
export function onSessionLost(): Promise<AuthPhase> {
  sso?.clear();
  if (!sso || flag.get()) return Promise.resolve({ kind: "login", message: null, ended: true });
  return silentLogin();
}
