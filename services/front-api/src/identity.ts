import { createPublicKey, type JsonWebKey, type KeyObject, verify } from "node:crypto";
import { b64uDecode, b64uDecodeString } from "@flowgate/protocol";

export interface Identity {
  /** Stable user id (the JWT `sub`). */
  userId: string;
}

export interface IdentityVerifier {
  /** Returns the identity for a valid bearer token, or null. Never throws. */
  verify(token: string): Promise<Identity | null>;
}

interface Jwk extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

const JWKS_TTL_MS = 10 * 60_000;
const MIN_FORCED_REFRESH_MS = 30_000;

type Alg = "RS256" | "ES256" | "EdDSA";
const ALGS: readonly string[] = ["RS256", "ES256", "EdDSA"];

/** Verifies RS256 / ES256 / EdDSA JWTs against a JWKS URL (cached 10 min). */
export class JwksIdentityVerifier implements IdentityVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly jwksUrl: string,
    private readonly clock: () => number = Date.now,
    private readonly fetchImpl: typeof fetch = fetch,
    /** Expected `iss` / `aud`. When null the claim is not checked (dev only; config enforces both in production). */
    private readonly claimsPolicy: { issuer: string | null; audience: string | null } = {
      issuer: null,
      audience: null,
    },
  ) {}

  async verify(token: string): Promise<Identity | null> {
    try {
      return await this.verifyOrThrow(token);
    } catch {
      return null;
    }
  }

  private async verifyOrThrow(token: string): Promise<Identity | null> {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(b64uDecodeString(h)) as { alg?: string; kid?: string };
    if (typeof header.alg !== "string" || !ALGS.includes(header.alg)) return null;
    // Algorithms: only RS256/ES256/EdDSA are listed (no `none`, no HMAC), and verifySig pins each
    // to its key type, so a public key can never be used as an HMAC secret.
    const key = await this.findKey(header.kid);
    if (!key) return null;
    const data = Buffer.from(`${h}.${p}`, "utf8");
    const sig = Buffer.from(b64uDecode(s));
    if (!verifySig(header.alg as Alg, data, key, sig)) return null;
    const claims = JSON.parse(b64uDecodeString(p)) as Record<string, unknown>;
    const nowSec = Math.floor(this.clock() / 1000);
    if (typeof claims.exp !== "number" || nowSec > claims.exp) return null;
    if (typeof claims.nbf === "number" && nowSec < claims.nbf) return null;
    if (typeof claims.sub !== "string" || claims.sub === "") return null;
    const { issuer, audience } = this.claimsPolicy;
    if (issuer !== null && claims.iss !== issuer) return null;
    if (audience !== null && !audienceMatches(claims.aud, audience)) return null;
    return { userId: claims.sub };
  }

  private async findKey(kid: string | undefined): Promise<KeyObject | null> {
    const now = this.clock();
    if (now - this.fetchedAt > JWKS_TTL_MS) await this.refresh();
    let key = this.lookup(kid);
    if (!key && now - this.fetchedAt > MIN_FORCED_REFRESH_MS) {
      await this.refresh(); // key rotation: unknown kid
      key = this.lookup(kid);
    }
    return key;
  }

  private lookup(kid: string | undefined): KeyObject | null {
    if (kid !== undefined) return this.keys.get(kid) ?? null;
    return this.keys.size === 1 ? ([...this.keys.values()][0] ?? null) : null;
  }

  private refresh(): Promise<void> {
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const at = this.clock();
    try {
      const res = await this.fetchImpl(this.jwksUrl, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
      const body = (await res.json()) as { keys?: Jwk[] };
      const next = new Map<string, KeyObject>();
      for (const jwk of body.keys ?? []) {
        if (typeof jwk.kid !== "string" || (jwk.use && jwk.use !== "sig")) continue;
        try {
          next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
        } catch {
          // skip unusable keys
        }
      }
      this.keys = next;
    } catch {
      // keep the previous key set; retry after the forced-refresh interval
    } finally {
      this.fetchedAt = at;
    }
  }
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  return Array.isArray(aud) && aud.includes(expected);
}

function verifySig(alg: Alg, data: Buffer, key: KeyObject, sig: Buffer): boolean {
  switch (alg) {
    case "RS256":
      return key.asymmetricKeyType === "rsa" && verify("sha256", data, key, sig);
    case "ES256":
      return (
        key.asymmetricKeyType === "ec" &&
        verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig)
      );
    case "EdDSA":
      return key.asymmetricKeyType === "ed25519" && verify(null, data, key, sig);
  }
}
