import { sso } from "../auth/index.ts";
import { HttpAdminClient } from "./http.ts";
import { MockAdminClient } from "./mock.ts";
import type { AdminClient } from "./types.ts";

export { AdminApiError } from "./problem.ts";
export type { AdminClient } from "./types.ts";

export const QUEUE_PAGE_ORIGIN =
  (import.meta.env.VITE_QUEUE_PAGE_ORIGIN as string | undefined) ?? "http://localhost:5173";
const API = import.meta.env.VITE_ADMIN_API as string | undefined;

const TOKEN_KEY = "flowgate:admin:token";
export const getToken = (): string | null => {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};
export const setToken = (t: string | null) => {
  try {
    if (t) sessionStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // storage unavailable: the token lives for this page load only
  }
};

export const isMock = (params: URLSearchParams): boolean => params.get("mock") === "1" || !API;

/** Set by `App`: what to do when the API answers 401 (SSO: silent re-login; dev: login form). */
export const authHooks: { onUnauthenticated: () => void } = { onUnauthenticated: () => {} };

/** Bearer for API calls: the SSO session when configured, else the pasted dev token. */
const bearer = (): Promise<string | null> | string | null => (sso ? sso.bearer() : getToken());

export function createClient(params: URLSearchParams): { client: AdminClient; mock: boolean } {
  if (isMock(params)) {
    return {
      client: new MockAdminClient({
        role: params.get("role") ?? "admin",
        assetOrigin: QUEUE_PAGE_ORIGIN,
      }),
      mock: true,
    };
  }
  return {
    client: new HttpAdminClient({
      baseUrl: API ?? "",
      getToken: async () => (await bearer()) ?? getToken(),
      onUnauthenticated: () => authHooks.onUnauthenticated(),
    }),
    mock: false,
  };
}
