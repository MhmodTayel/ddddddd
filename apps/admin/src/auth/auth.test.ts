import { describe, expect, it } from "vitest";
import {
  beginLogin,
  buildAuthorizeUrl,
  completeLogin,
  type Discovery,
  discover,
  type OidcConfig,
  OidcError,
  parseCallback,
  readOidcConfig,
  refreshTokens,
} from "./oidc.ts";
import { base64url, base64urlToString, codeChallengeS256, randomString } from "./pkce.ts";
import { SsoSession } from "./session.ts";

const ISSUER = "https://sso.tazkarti.example";
const cfg: OidcConfig = {
  issuer: ISSUER,
  clientId: "flowgate-admin",
  scope: "openid profile email",
  redirectUri: "https://admin.flowgate.example/auth/callback",
  tokenUse: "access",
};

function memStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> & {
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

const jwt = (claims: Record<string, unknown>) =>
  `${base64url(new TextEncoder().encode('{"alg":"none"}'))}.${base64url(
    new TextEncoder().encode(JSON.stringify(claims)),
  )}.sig`;

/** A fake IdP: discovery, authorize (done by the test), token endpoint with PKCE verification. */
class FakeIdp {
  codes = new Map<
    string,
    { challenge: string; nonce: string; redirectUri: string; clientId: string }
  >();
  refreshTokens = new Set<string>();
  issueRefresh = false;
  now = 1_800_000_000_000;
  log: string[] = [];
  tokenCalls: URLSearchParams[] = [];
  expiresIn = 300;

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    this.log.push(`${init?.method ?? "GET"} ${url}`);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
      });
    }
    if (url === `${ISSUER}/token`) return this.token(new URLSearchParams(String(init?.body)));
    return new Response("nope", { status: 404 });
  };

  /** The user logs in: returns the redirect back to the app (`?code=…&state=…`). */
  authorize(authorizeUrl: string): string {
    const q = new URL(authorizeUrl).searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("code_challenge_method")).toBe("S256");
    const code = `code-${this.codes.size + 1}`;
    this.codes.set(code, {
      challenge: q.get("code_challenge") ?? "",
      nonce: q.get("nonce") ?? "",
      redirectUri: q.get("redirect_uri") ?? "",
      clientId: q.get("client_id") ?? "",
    });
    return `?code=${code}&state=${q.get("state")}`;
  }

  private async token(body: URLSearchParams): Promise<Response> {
    this.tokenCalls.push(body);
    const grant = body.get("grant_type");
    if (grant === "refresh_token") {
      if (!this.refreshTokens.has(body.get("refresh_token") ?? "")) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: jwt({ sub: "u", aud: "flowgate-admin", n: this.tokenCalls.length }),
        refresh_token: body.get("refresh_token"),
        expires_in: this.expiresIn,
      });
    }
    const rec = this.codes.get(body.get("code") ?? "");
    if (!rec) return Response.json({ error: "invalid_grant" }, { status: 400 });
    this.codes.delete(body.get("code") ?? ""); // single use
    const verifier = body.get("code_verifier") ?? "";
    if ((await codeChallengeS256(verifier)) !== rec.challenge) {
      return Response.json({ error: "invalid_grant", error_description: "PKCE" }, { status: 400 });
    }
    if (body.get("redirect_uri") !== rec.redirectUri || body.get("client_id") !== rec.clientId) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const refresh = this.issueRefresh ? "rt-1" : undefined;
    if (refresh) this.refreshTokens.add(refresh);
    return Response.json({
      access_token: jwt({ sub: "u", aud: "flowgate-admin" }),
      id_token: jwt({
        iss: ISSUER,
        aud: rec.clientId,
        nonce: rec.nonce,
        exp: this.now / 1000 + 3600,
        sub: "u",
      }),
      ...(refresh ? { refresh_token: refresh } : {}),
      expires_in: this.expiresIn,
    });
  }
}

const deps = (idp: FakeIdp, storage = memStorage()) => ({
  fetch: idp.fetch,
  storage,
  now: () => idp.now,
});

describe("PKCE", () => {
  it("computes the RFC 7636 S256 challenge (appendix B vector)", async () => {
    expect(await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
  it("makes url-safe random strings of a valid verifier length", () => {
    const a = randomString(32);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomString(32)).not.toBe(a);
  });
  it("round-trips base64url", () => {
    expect(base64urlToString(base64url(new TextEncoder().encode("héllo ✓")))).toBe("héllo ✓");
  });
});

describe("config and discovery", () => {
  it("is null without issuer and client id, defaults the scope, derives the redirect", () => {
    expect(readOidcConfig({}, "https://a.x")).toBeNull();
    expect(readOidcConfig({ VITE_OIDC_ISSUER: "https://i" }, "https://a.x")).toBeNull();
    const c = readOidcConfig(
      { VITE_OIDC_ISSUER: "https://sso.x/", VITE_OIDC_CLIENT_ID: "c" },
      "https://admin.x",
    );
    expect(c).toMatchObject({
      issuer: "https://sso.x",
      scope: "openid profile email",
      redirectUri: "https://admin.x/auth/callback",
      tokenUse: "access",
    });
    expect(
      readOidcConfig(
        {
          VITE_OIDC_ISSUER: "https://sso.x",
          VITE_OIDC_CLIENT_ID: "c",
          VITE_OIDC_SCOPE: "openid roles",
          VITE_OIDC_TOKEN_USE: "id",
        },
        "https://admin.x",
      ),
    ).toMatchObject({ scope: "openid roles", tokenUse: "id" });
  });
  it("rejects a discovery document for another issuer", async () => {
    const f = (async () =>
      Response.json({
        issuer: "https://evil.example",
        authorization_endpoint: "https://evil.example/a",
        token_endpoint: "https://evil.example/t",
      })) as unknown as typeof fetch;
    await expect(discover(cfg, f)).rejects.toMatchObject({ code: "issuer_mismatch" });
  });
  it("builds an authorize URL with prompt=none only when silent", () => {
    const disc: Discovery = {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
    };
    const base = { state: "s", nonce: "n", challenge: "c" };
    const u = new URL(buildAuthorizeUrl({ ...cfg, audience: "flowgate-admin" }, disc, base));
    expect(u.searchParams.get("client_id")).toBe("flowgate-admin");
    expect(u.searchParams.get("scope")).toBe("openid profile email");
    expect(u.searchParams.get("audience")).toBe("flowgate-admin");
    expect(u.searchParams.has("prompt")).toBe(false);
    expect(
      new URL(buildAuthorizeUrl(cfg, disc, { ...base, silent: true })).searchParams.get("prompt"),
    ).toBe("none");
  });
});

describe("callback parsing", () => {
  it("parses code+state, errors, and ignores other URLs", () => {
    expect(parseCallback("?code=abc&state=xyz")).toEqual({
      kind: "code",
      code: "abc",
      state: "xyz",
    });
    expect(parseCallback("?error=login_required&error_description=No+session&state=s")).toEqual({
      kind: "error",
      error: "login_required",
      description: "No session",
      state: "s",
    });
    expect(parseCallback("?code=abc")).toBeNull(); // no state
    expect(parseCallback("")).toBeNull();
  });
});

describe("authorization code + PKCE flow against a fake IdP", () => {
  it("logs in end to end and returns to the original route", async () => {
    const idp = new FakeIdp();
    const d = deps(idp);
    const url = await beginLogin(cfg, d, { returnTo: "#/rooms/egypt-morocco/live" });
    // state, nonce and verifier are in sessionStorage for the round trip
    const pending = JSON.parse(d.storage.getItem("flowgate:admin:oidc:pending") ?? "null");
    expect(pending).toMatchObject({ returnTo: "#/rooms/egypt-morocco/live" });
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const back = idp.authorize(url);
    const { tokens, returnTo } = await completeLogin(cfg, d, back);
    expect(returnTo).toBe("#/rooms/egypt-morocco/live");
    expect(tokens.accessToken.split(".")).toHaveLength(3);
    expect(tokens.expiresAt).toBe(idp.now + 300_000);
    // the pending record is consumed
    expect(d.storage.getItem("flowgate:admin:oidc:pending")).toBeNull();
    // the token request never carried a secret, only the PKCE verifier
    const body = idp.tokenCalls[0];
    expect(body?.get("client_secret")).toBeNull();
    expect(body?.get("code_verifier")).toBe(pending.verifier);
  });
  it("uses the id token as bearer when configured (client id = API audience)", async () => {
    const idp = new FakeIdp();
    const d = deps(idp);
    const c: OidcConfig = { ...cfg, tokenUse: "id" };
    const { tokens } = await completeLogin(c, d, idp.authorize(await beginLogin(c, d)));
    expect(tokens.accessToken).toBe(tokens.idToken);
    expect(tokens.expiresAt).toBe(idp.now + 3_600_000);
  });
  it("rejects a callback whose state does not match (CSRF) and a replayed callback", async () => {
    const idp = new FakeIdp();
    const d = deps(idp);
    const back = idp.authorize(await beginLogin(cfg, d));
    await expect(
      completeLogin(cfg, d, back.replace(/state=[^&]+/, "state=forged")),
    ).rejects.toMatchObject({ code: "state_mismatch" });
    // the pending record was single-use: even the genuine callback now fails
    await expect(completeLogin(cfg, d, back)).rejects.toMatchObject({ code: "state_mismatch" });
    expect(idp.tokenCalls).toHaveLength(0); // never reached the token endpoint
  });
  it("rejects an ID token with the wrong nonce", async () => {
    const idp = new FakeIdp();
    const d = deps(idp);
    const url = await beginLogin(cfg, d);
    const back = idp.authorize(url);
    const rec = [...idp.codes.values()][0];
    if (rec) rec.nonce = "someone-elses-nonce";
    await expect(completeLogin(cfg, d, back)).rejects.toMatchObject({ code: "nonce_mismatch" });
  });
  it("surfaces IdP errors and tells interactive from fatal ones", async () => {
    const idp = new FakeIdp();
    const d = deps(idp);
    await beginLogin(cfg, d, { silent: true });
    const s = JSON.parse(d.storage.getItem("flowgate:admin:oidc:pending") ?? "{}").state;
    const e = await completeLogin(cfg, d, `?error=login_required&state=${s}`).catch((x) => x);
    expect(e).toBeInstanceOf(OidcError);
    expect(e.needsInteraction).toBe(true);
    await beginLogin(cfg, d);
    const e2 = await completeLogin(cfg, d, "?error=access_denied&error_description=No+way").catch(
      (x) => x,
    );
    expect(e2).toMatchObject({ code: "access_denied", message: "No way" });
    expect(e2.needsInteraction).toBe(false);
  });
  it("fails the token exchange when the PKCE verifier does not match", async () => {
    const idp = new FakeIdp();
    const d = deps(idp);
    const back = idp.authorize(await beginLogin(cfg, d));
    const rec = [...idp.codes.values()][0];
    if (rec) rec.challenge = "tampered";
    await expect(completeLogin(cfg, d, back)).rejects.toMatchObject({ code: "invalid_grant" });
  });
});

describe("SsoSession (memory-only tokens)", () => {
  const login = async (idp: FakeIdp) => {
    const nav: string[] = [];
    const storage = memStorage();
    const s = new SsoSession(cfg, deps(idp, storage), (u) => nav.push(u));
    await s.login({ returnTo: "#/audit" });
    const back = idp.authorize(nav[0] as string);
    return { s, nav, storage, back };
  };

  it("holds tokens in memory only and serves the bearer", async () => {
    const idp = new FakeIdp();
    const { s, storage, back } = await login(idp);
    expect(await s.bearer()).toBeNull();
    expect(await s.handleCallback(back)).toBe("#/audit");
    expect(s.signedIn).toBe(true);
    expect(await s.bearer()).toMatch(/^[\w-]+\.[\w-]+\.sig$/);
    // nothing token-like was persisted
    expect([...storage.map.values()].join(" ")).not.toMatch(/sig/);
    s.clear();
    expect(await s.bearer()).toBeNull();
  });
  it("refreshes with the refresh token shortly before expiry (single flight)", async () => {
    const idp = new FakeIdp();
    idp.issueRefresh = true;
    const { s, back } = await login(idp);
    await s.handleCallback(back);
    const first = await s.bearer();
    idp.now += 280_000; // inside the 30 s skew window of a 300 s token
    const [a, b] = await Promise.all([s.bearer(), s.bearer()]);
    expect(a).toBe(b);
    expect(a).not.toBe(first);
    expect(idp.tokenCalls.filter((c) => c.get("grant_type") === "refresh_token")).toHaveLength(1);
  });
  it("drops the session when there is no refresh token and the access token expired", async () => {
    const idp = new FakeIdp();
    const { s, back } = await login(idp);
    await s.handleCallback(back);
    idp.now += 400_000;
    expect(await s.bearer()).toBeNull();
    expect(s.signedIn).toBe(false);
  });
  it("drops the session when the refresh token is rejected", async () => {
    const idp = new FakeIdp();
    idp.issueRefresh = true;
    const { s, back } = await login(idp);
    await s.handleCallback(back);
    idp.refreshTokens.clear();
    idp.now += 400_000;
    expect(await s.bearer()).toBeNull();
    expect(s.signedIn).toBe(false);
  });
  it("starts a silent re-login with prompt=none", async () => {
    const idp = new FakeIdp();
    const nav: string[] = [];
    const s = new SsoSession(cfg, deps(idp), (u) => nav.push(u));
    await s.login({ silent: true });
    expect(new URL(nav[0] as string).searchParams.get("prompt")).toBe("none");
  });
  it("refreshTokens keeps the refresh token when the IdP does not rotate it", async () => {
    const idp = new FakeIdp();
    idp.refreshTokens.add("rt-1");
    const t = await refreshTokens(cfg, deps(idp), "rt-1");
    expect(t.refreshToken).toBe("rt-1");
  });
});
