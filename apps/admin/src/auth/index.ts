import { type OidcConfig, readOidcConfig } from "./oidc.ts";
import { SsoSession } from "./session.ts";

export { CALLBACK_PATH, OidcError } from "./oidc.ts";
export { SsoSession } from "./session.ts";

/** SSO configuration from `VITE_OIDC_*` (null = not configured: dev-token login only). */
export const oidcConfig: OidcConfig | null = readOidcConfig(
  import.meta.env as Record<string, string | undefined>,
  location.origin,
);

/** Dev-token form next to (or instead of) SSO: local work, or explicitly enabled. */
export const allowDevToken: boolean =
  !oidcConfig || import.meta.env.DEV || import.meta.env.VITE_ALLOW_DEV_TOKEN === "1";

export const sso: SsoSession | null = oidcConfig
  ? new SsoSession(oidcConfig, { fetch: (...a) => fetch(...a), storage: sessionStorage }, (url) =>
      location.assign(url),
    )
  : null;

export const isCallbackPath = (path = location.pathname): boolean =>
  path.replace(/\/$/, "") === "/auth/callback";
