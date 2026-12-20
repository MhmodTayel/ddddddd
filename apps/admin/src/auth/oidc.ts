/**
 * OIDC Authorization Code + PKCE for a public client (no client secret), in the browser.
 * Pure functions over injected `fetch`, `storage` and `crypto`, so the whole flow is unit-testable.
 *
 * Security notes:
 * - `state`, `nonce` and `code_verifier` live in sessionStorage for the one redirect round trip and
 *   are deleted as soon as the callback is read (a replayed callback fails the state check).
 * - Tokens never touch storage: they stay in memory (see `session.ts`).
 * - The id token arrives straight from the token endpoint over TLS, so (OIDC Core §3.1.3.7) its
 *   signature is not re-checked here; `iss`, `aud`, `exp` and `nonce` are. The admin API verifies
 *   the bearer token's signature against the issuer's JWKS on every request.
 */
import { base64urlToString, codeChallengeS256, randomString } from "./pkce.ts";

export interface OidcConfig {
  /** Issuer URL (no trailing slash needed). Discovery is `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  clientId: string;
  scope: string;
  /** Exact redirect URI registered at the IdP, e.g. `https://admin.flowgate.example/auth/callback`. */
  redirectUri: string;
  /** Optional API audience (`audience` authorize parameter: Auth0/Keycloak-style; ignored by others). */
  audience?: string;
  /**
   * Which token the admin API gets as Bearer. Its `aud` must contain `ADMIN_OIDC_AUDIENCE`:
   * "access" when the IdP issues a JWT access token for that audience; "id" when the SPA client id
   * IS the audience (register the client as `flowgate-admin`).
   */
  tokenUse: "access" | "id";
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
}

export interface TokenSet {
  accessToken: string;
  idToken: string | null;
  refreshToken: string | null;
  /** Epoch ms when the token used as Bearer expires. */
  expiresAt: number;
}

export interface OidcDeps {
  fetch: typeof fetch;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  crypto?: Crypto;
  now?: () => number;
}

export class OidcError extends Error {
  /** `login_required` and friends: a silent attempt failed, show the interactive login. */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OidcError";
  }
  get needsInteraction(): boolean {
    return [
      "login_required",
      "interaction_required",
      "consent_required",
      "account_selection_required",
    ].includes(this.code);
  }
}

const PENDING_KEY = "flowgate:admin:oidc:pending";
export const CALLBACK_PATH = "/auth/callback";
const DEFAULT_SCOPE = "openid profile email";

interface Pending {
  state: string;
  nonce: string;
  verifier: string;
  /** Where to return after login (a hash route like `#/rooms/x`). */
  returnTo: string;
}

/** Reads `VITE_OIDC_*` values; null when SSO is not configured (dev-token login only). */
export function readOidcConfig(
  env: Record<string, string | undefined>,
  origin: string,
): OidcConfig | null {
  const issuer = env.VITE_OIDC_ISSUER?.trim();
  const clientId = env.VITE_OIDC_CLIENT_ID?.trim();
  if (!issuer || !clientId) return null;
  const audience = env.VITE_OIDC_AUDIENCE?.trim();
  return {
    issuer: issuer.replace(/\/$/, ""),
    clientId,
    scope: env.VITE_OIDC_SCOPE?.trim() || DEFAULT_SCOPE,
    redirectUri: `${origin}${CALLBACK_PATH}`,
    ...(audience ? { audience } : {}),
    tokenUse: env.VITE_OIDC_TOKEN_USE === "id" ? "id" : "access",
  };
}

export async function discover(cfg: OidcConfig, f: typeof fetch): Promise<Discovery> {
  const res = await f(`${cfg.issuer}/.well-known/openid-configuration`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new OidcError("discovery_failed", `Discovery failed (HTTP ${res.status})`);
  const d = (await res.json()) as Partial<Discovery>;
  if (!d.authorization_endpoint || !d.token_endpoint) {
    throw new OidcError(
      "discovery_failed",
      "Discovery document has no authorization/token endpoint",
    );
  }
  if (d.issuer && d.issuer.replace(/\/$/, "") !== cfg.issuer) {
    throw new OidcError("issuer_mismatch", "Discovery issuer does not match VITE_OIDC_ISSUER");
  }
  return d as Discovery;
}

export function buildAuthorizeUrl(
  cfg: OidcConfig,
  disc: Discovery,
  p: { state: string; nonce: string; challenge: string; silent?: boolean },
): string {
  const u = new URL(disc.authorization_endpoint);
  const q = u.searchParams;
  q.set("response_type", "code");
  q.set("client_id", cfg.clientId);
  q.set("redirect_uri", cfg.redirectUri);
  q.set("scope", cfg.scope);
  q.set("state", p.state);
  q.set("nonce", p.nonce);
  q.set("code_challenge", p.challenge);
  q.set("code_challenge_method", "S256");
  if (cfg.audience) q.set("audience", cfg.audience);
  if (p.silent) q.set("prompt", "none");
  return u.toString();
}

/**
 * Starts a login: stores state/nonce/verifier and returns the IdP URL to navigate to.
 * `silent` adds `prompt=none` (re-login without UI when the IdP session is still alive).
 */
export async function beginLogin(
  cfg: OidcConfig,
  deps: OidcDeps,
  opts: { returnTo?: string; silent?: boolean } = {},
): Promise<string> {
  const c = deps.crypto ?? globalThis.crypto;
  const disc = await discover(cfg, deps.fetch);
  const pending: Pending = {
    state: randomString(24, c),
    nonce: randomString(24, c),
    verifier: randomString(32, c),
    returnTo: opts.returnTo ?? "#/",
  };
  deps.storage.setItem(PENDING_KEY, JSON.stringify(pending));
  return buildAuthorizeUrl(cfg, disc, {
    state: pending.state,
    nonce: pending.nonce,
    challenge: await codeChallengeS256(pending.verifier, c),
    ...(opts.silent ? { silent: true } : {}),
  });
}

export type CallbackParams =
  | { kind: "code"; code: string; state: string }
  | { kind: "error"; error: string; description: string | null; state: string | null };

/** Parses the redirect's query string (`?code=…&state=…` or `?error=…`). Null: not a callback. */
export function parseCallback(search: string): CallbackParams | null {
  const q = new URLSearchParams(search);
  const state = q.get("state");
  const error = q.get("error");
  if (error) return { kind: "error", error, description: q.get("error_description"), state };
  const code = q.get("code");
  if (code && state) return { kind: "code", code, state };
  return null;
}

function takePending(storage: OidcDeps["storage"]): Pending | null {
  const raw = storage.getItem(PENDING_KEY);
  storage.removeItem(PENDING_KEY); // single use, even when the callback turns out to be invalid
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Pending;
  } catch {
    return null;
  }
}

interface JwtClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nonce?: string;
}

export function decodeJwtClaims(jwt: string): JwtClaims {
  const part = jwt.split(".")[1];
  if (!part) throw new OidcError("bad_token", "Malformed ID token");
  try {
    return JSON.parse(base64urlToString(part)) as JwtClaims;
  } catch {
    throw new OidcError("bad_token", "Malformed ID token");
  }
}

interface TokenResponse {
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function postToken(
  disc: Discovery,
  body: Record<string, string>,
  f: typeof fetch,
): Promise<TokenResponse> {
  const res = await f(disc.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || json.error) {
    throw new OidcError(
      json.error ?? "token_failed",
      json.error_description ?? `Token endpoint HTTP ${res.status}`,
    );
  }
  return json;
}

function toTokenSet(
  cfg: OidcConfig,
  r: TokenResponse,
  now: number,
  prevRefresh?: string | null,
): TokenSet {
  const bearer = cfg.tokenUse === "id" ? r.id_token : r.access_token;
  if (!bearer) throw new OidcError("bad_token", `The IdP returned no ${cfg.tokenUse} token`);
  let expiresAt = now + (r.expires_in ?? 300) * 1000;
  if (cfg.tokenUse === "id" && r.id_token) {
    const exp = decodeJwtClaims(r.id_token).exp;
    if (typeof exp === "number") expiresAt = exp * 1000;
  }
  return {
    accessToken: bearer,
    idToken: r.id_token ?? null,
    refreshToken: r.refresh_token ?? prevRefresh ?? null,
    expiresAt,
  };
}

/** Validates the callback (state, error) and exchanges the code. Returns tokens and `returnTo`. */
export async function completeLogin(
  cfg: OidcConfig,
  deps: OidcDeps,
  search: string,
): Promise<{ tokens: TokenSet; returnTo: string }> {
  const now = (deps.now ?? Date.now)();
  const cb = parseCallback(search);
  const pending = takePending(deps.storage);
  if (!cb) throw new OidcError("bad_callback", "This is not a sign-in response.");
  if (cb.kind === "error") {
    throw new OidcError(cb.error, cb.description ?? `Sign-in failed (${cb.error})`);
  }
  if (!pending || pending.state !== cb.state) {
    throw new OidcError(
      "state_mismatch",
      "The sign-in response does not match this browser session.",
    );
  }
  const disc = await discover(cfg, deps.fetch);
  const r = await postToken(
    disc,
    {
      grant_type: "authorization_code",
      code: cb.code,
      redirect_uri: cfg.redirectUri,
      client_id: cfg.clientId,
      code_verifier: pending.verifier,
    },
    deps.fetch,
  );
  if (r.id_token) {
    const claims = decodeJwtClaims(r.id_token);
    if (claims.nonce !== pending.nonce) {
      throw new OidcError("nonce_mismatch", "The ID token nonce does not match.");
    }
    if (claims.iss && claims.iss.replace(/\/$/, "") !== cfg.issuer) {
      throw new OidcError("issuer_mismatch", "The ID token issuer is not the configured issuer.");
    }
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(cfg.clientId)) {
      throw new OidcError("audience_mismatch", "The ID token was issued for a different client.");
    }
    if (typeof claims.exp === "number" && claims.exp * 1000 <= now) {
      throw new OidcError("bad_token", "The ID token has already expired.");
    }
  } else if (cfg.scope.split(/\s+/).includes("openid")) {
    throw new OidcError("bad_token", "The IdP returned no ID token for an openid request.");
  }
  return { tokens: toTokenSet(cfg, r, now), returnTo: pending.returnTo };
}

/** Exchanges a refresh token (only when the IdP issued one). */
export async function refreshTokens(
  cfg: OidcConfig,
  deps: OidcDeps,
  refreshToken: string,
): Promise<TokenSet> {
  const disc = await discover(cfg, deps.fetch);
  const r = await postToken(
    disc,
    { grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId },
    deps.fetch,
  );
  return toTokenSet(cfg, r, (deps.now ?? Date.now)(), refreshToken);
}
