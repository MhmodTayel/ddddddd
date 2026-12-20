import {
  beginLogin,
  completeLogin,
  type OidcConfig,
  type OidcDeps,
  OidcError,
  refreshTokens,
  type TokenSet,
} from "./oidc.ts";

/** Refresh this long before expiry so a request never carries a token that dies in flight. */
const SKEW_MS = 30_000;

/**
 * In-memory token holder for the SSO session. Nothing here is persisted: a full page reload loses
 * the tokens and triggers a silent re-login (`prompt=none`), which is seamless while the IdP's own
 * session cookie is alive. With a refresh token (when the IdP issues one for this public client),
 * the bearer is renewed in the background without any redirect.
 */
export class SsoSession {
  private tokens: TokenSet | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly cfg: OidcConfig,
    private readonly deps: OidcDeps,
    private readonly navigate: (url: string) => void,
  ) {}

  private now = () => (this.deps.now ?? Date.now)();

  get signedIn(): boolean {
    return this.tokens !== null;
  }

  /** Handles the redirect back from the IdP. Returns the hash route to restore. */
  async handleCallback(search: string): Promise<string> {
    const { tokens, returnTo } = await completeLogin(this.cfg, this.deps, search);
    this.tokens = tokens;
    return returnTo;
  }

  /** Bearer for the next API call (refreshes first when about to expire), or null. */
  async bearer(): Promise<string | null> {
    const t = this.tokens;
    if (!t) return null;
    if (t.expiresAt - this.now() > SKEW_MS) return t.accessToken;
    if (t.refreshToken) {
      this.refreshing ??= this.refresh(t.refreshToken).finally(() => {
        this.refreshing = null;
      });
      await this.refreshing;
      return this.tokens?.accessToken ?? null;
    }
    this.tokens = null; // expired and no refresh token: the caller logs in again
    return null;
  }

  private async refresh(refreshToken: string): Promise<void> {
    try {
      this.tokens = await refreshTokens(this.cfg, this.deps, refreshToken);
    } catch (e) {
      if (e instanceof OidcError)
        this.tokens = null; // invalid_grant etc.
      else throw e;
    }
  }

  /** Redirects to the IdP. `silent` = `prompt=none`. */
  async login(opts: { returnTo?: string; silent?: boolean } = {}): Promise<void> {
    this.navigate(await beginLogin(this.cfg, this.deps, opts));
  }

  /** Forget the tokens (sign out of the console; the IdP session is left alone). */
  clear(): void {
    this.tokens = null;
  }
}
