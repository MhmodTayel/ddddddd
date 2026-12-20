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

/**
 * TODO(wave4): production login is OIDC (authorization-code + PKCE against the IdP); replace
 * `getToken` with the token provider and drop the dev token form in `screens/Login.tsx`.
 */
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
  return { client: new HttpAdminClient({ baseUrl: API ?? "", getToken }), mock: false };
}
