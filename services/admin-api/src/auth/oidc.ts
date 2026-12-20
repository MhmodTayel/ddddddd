import { createPublicKey, type JsonWebKey, type KeyObject, verify } from "node:crypto";
import type { AdminUser } from "@flowgate/protocol";
import { filterRoles } from "../config.ts";

export type FetchLike = (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

interface Jwk extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

const CACHE_MS = 10 * 60_000;

const b64u = (s: string): Buffer => Buffer.from(s, "base64url");

/** Verifies RS256/ES256 JWTs against the issuer's JWKS (cached; refreshed on an unknown kid). */
export class OidcVerifier {
  private jwksUri: string | null = null;
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;

  constructor(
    private readonly opts: { issuer: string; audience: string; rolesClaim: string },
    private readonly fetchFn: FetchLike = (u) => fetch(u),
    private readonly now: () => number = Date.now,
  ) {}

  private async getJson(url: string): Promise<unknown> {
    const res = await this.fetchFn(url);
    if (!res.ok) throw new Error(`GET ${url} failed`);
    return res.json();
  }

  private async refresh(): Promise<void> {
    if (!this.jwksUri) {
      const disc = (await this.getJson(`${this.opts.issuer}/.well-known/openid-configuration`)) as {
        jwks_uri?: string;
      };
      if (!disc.jwks_uri) throw new Error("discovery has no jwks_uri");
      this.jwksUri = disc.jwks_uri;
    }
    const set = (await this.getJson(this.jwksUri)) as { keys?: Jwk[] };
    const next = new Map<string, KeyObject>();
    for (const jwk of set.keys ?? []) {
      if (!jwk.kid || (jwk.use && jwk.use !== "sig")) continue;
      try {
        next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
      } catch {
        // unsupported key type: skip
      }
    }
    this.keys = next;
    this.fetchedAt = this.now();
  }

  private async keyFor(kid: string): Promise<KeyObject | null> {
    if (this.keys.size === 0 || this.now() - this.fetchedAt > CACHE_MS) await this.refresh();
    let key = this.keys.get(kid);
    // Unknown kid: the issuer may have rotated; refetch at most every 30 s.
    if (!key && this.now() - this.fetchedAt > 30_000) {
      await this.refresh();
      key = this.keys.get(kid);
    }
    return key ?? null;
  }

  /** Returns the admin user, or null when the token is invalid in any way. */
  async verifyToken(token: string): Promise<AdminUser | null> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [h, p, s] = parts as [string, string, string];
      const header = JSON.parse(b64u(h).toString("utf8")) as { alg?: string; kid?: string };
      if (header.alg !== "RS256" && header.alg !== "ES256") return null;
      if (!header.kid) return null;
      const key = await this.keyFor(header.kid);
      if (!key) return null;
      const data = Buffer.from(`${h}.${p}`);
      const ok =
        header.alg === "RS256"
          ? verify("sha256", data, key, b64u(s))
          : verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, b64u(s));
      if (!ok) return null;
      const c = JSON.parse(b64u(p).toString("utf8")) as Record<string, unknown>;
      if (c.iss !== this.opts.issuer && c.iss !== `${this.opts.issuer}/`) return null;
      const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
      if (!aud.includes(this.opts.audience)) return null;
      if (typeof c.exp !== "number" || c.exp * 1000 <= this.now()) return null;
      if (typeof c.nbf === "number" && c.nbf * 1000 > this.now() + 30_000) return null;
      if (typeof c.sub !== "string") return null;
      const name = c.name ?? c.preferred_username ?? c.sub;
      return {
        id: c.sub,
        name: String(name),
        email: typeof c.email === "string" ? c.email : null,
        roles: filterRoles(c[this.opts.rolesClaim]),
      };
    } catch {
      return null;
    }
  }
}
