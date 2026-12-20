import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";

export type JwtAlg = "RS256" | "ES256" | "EdDSA";

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function signJwtWith(
  alg: JwtAlg,
  key: KeyObject,
  kid: string | undefined,
  claims: Record<string, unknown>,
): string {
  const h = b64u(JSON.stringify({ alg, ...(kid ? { kid } : {}), typ: "JWT" }));
  const p = b64u(JSON.stringify(claims));
  const data = Buffer.from(`${h}.${p}`);
  const sig =
    alg === "RS256"
      ? sign("sha256", data, key)
      : alg === "ES256"
        ? sign("sha256", data, { key, dsaEncoding: "ieee-p1363" })
        : sign(null, data, key);
  return `${h}.${p}.${b64u(sig)}`;
}

export function generateKey(alg: JwtAlg): { privateKey: KeyObject; publicKey: KeyObject } {
  if (alg === "RS256") return generateKeyPairSync("rsa", { modulusLength: 2048 });
  if (alg === "ES256") return generateKeyPairSync("ec", { namedCurve: "P-256" });
  return generateKeyPairSync("ed25519");
}

/** A fake `fetch` serving a JWKS for a locally generated key, plus a signer. */
export function fakeJwks(alg: JwtAlg, kid = "kid-1") {
  const { privateKey, publicKey } = generateKey(alg);
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig" };
  let fetches = 0;
  const jwks = (async () => {
    fetches++;
    return new Response(JSON.stringify({ keys: [jwk] }), {
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return {
    jwks,
    fetches: () => fetches,
    sign: (claims: Record<string, unknown>) => signJwtWith(alg, privateKey, kid, claims),
    privateKey,
  };
}
