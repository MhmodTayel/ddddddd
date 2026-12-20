import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { b64uEncode } from "@flowgate/protocol";
import { APPLE_APP_ATTESTATION_ROOT_PEM } from "./appleRoot.ts";
import { decodeCbor } from "./cbor.ts";
import { findExtension, OID_APPLE_NONCE_HEX, parseAppleNonceExtension } from "./der.ts";

export interface AppAttestKeyRecord {
  keyId: string;
  /** SPKI DER of the attested P-256 key. */
  publicKey: Uint8Array;
  signCount: number;
}

/** Persistence for attested keys (PostgreSQL `app_attest_key` in production). */
export interface AppAttestStore {
  /** Inserts a new key; false when the key id already exists. */
  insert(rec: AppAttestKeyRecord & { receipt: Uint8Array | null }): Promise<boolean>;
  get(keyId: string): Promise<AppAttestKeyRecord | null>;
  /** Atomically sets the counter to `next` only if `next` is greater than the stored one. */
  advanceCounter(keyId: string, next: number): Promise<boolean>;
}

export interface AppAttestOptions {
  /** `<TeamID>.<BundleID>`; its SHA-256 is the RP ID hash. */
  appId: string;
  /** Selects the accepted AAGUID: production keys vs. development-environment keys. */
  environment: "production" | "development";
  store: AppAttestStore;
  /** Root CA PEM(s); defaults to Apple's. Tests inject a fake root. */
  rootPem?: string | string[];
  now?: () => number;
}

export type AppAttestFailure =
  | "malformed"
  | "bad_challenge"
  | "unavailable"
  | "bad_chain"
  | "bad_nonce"
  | "bad_key_id"
  | "bad_rp_id"
  | "bad_counter"
  | "bad_aaguid"
  | "bad_signature"
  | "unknown_key"
  | "replay"
  | "key_exists";
export type AppAttestResult = { ok: true } | { ok: false; reason: AppAttestFailure };

const AAGUID = {
  production: Buffer.from("appattest\0\0\0\0\0\0\0", "latin1"),
  development: Buffer.from("appattestdevelop", "latin1"),
} as const;
const MAX_ATTESTATION_BYTES = 16 * 1024;
const MAX_ASSERTION_BYTES = 2 * 1024;

const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};
const eq = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && timingSafeEqual(a, b);

/** Accepts standard base64 or base64url (iOS hands out standard base64); returns the raw bytes. */
function decodeBase64(s: string, maxBytes: number): Buffer | null {
  if (typeof s !== "string" || s.length === 0 || s.length > maxBytes * 2) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
  const b = Buffer.from(s, "base64");
  return b.length > 0 && b.length <= maxBytes ? b : null;
}

/** Canonical key id (base64url of the 32-byte hash), or null when malformed. */
export function normalizeKeyId(keyId: string): string | null {
  const b = decodeBase64(keyId, 64);
  return b && b.length === 32 ? b64uEncode(b) : null;
}

function mapGet(m: unknown, key: string): unknown {
  return m instanceof Map ? m.get(key) : undefined;
}

function parseAuthData(a: Uint8Array) {
  if (a.length < 37) return null;
  return {
    rpIdHash: a.subarray(0, 32),
    flags: a[32] as number,
    counter: Buffer.from(a.subarray(33, 37)).readUInt32BE(0),
  };
}

export class AppAttestVerifier {
  private readonly roots: X509Certificate[];
  private readonly rpIdHash: Buffer;
  private readonly now: () => number;

  constructor(private readonly o: AppAttestOptions) {
    const pems = o.rootPem === undefined ? [APPLE_APP_ATTESTATION_ROOT_PEM] : [o.rootPem].flat();
    this.roots = pems.map((p) => new X509Certificate(p));
    this.rpIdHash = sha256(Buffer.from(o.appId, "utf8"));
    this.now = o.now ?? Date.now;
  }

  /**
   * Registration (Apple "Verifying an attestation"). `challenge` is the string the app used as
   * clientData; the caller has already checked that it is one of the nonces it issued.
   */
  async register(req: {
    keyId: string;
    attestation: string;
    challenge: string;
  }): Promise<AppAttestResult> {
    const keyId = normalizeKeyId(req.keyId);
    const raw = decodeBase64(req.attestation, MAX_ATTESTATION_BYTES);
    if (!keyId || !raw) return { ok: false, reason: "malformed" };
    let obj: unknown;
    try {
      obj = decodeCbor(raw);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const authData = mapGet(obj, "authData");
    const stmt = mapGet(obj, "attStmt");
    const x5c = mapGet(stmt, "x5c");
    const receipt = mapGet(stmt, "receipt");
    if (
      mapGet(obj, "fmt") !== "apple-appattest" ||
      !(authData instanceof Uint8Array) ||
      !Array.isArray(x5c) ||
      x5c.length < 2 ||
      !x5c.every((c) => c instanceof Uint8Array)
    ) {
      return { ok: false, reason: "malformed" };
    }
    const chain = this.verifyChain(x5c as Uint8Array[]);
    if (!chain) return { ok: false, reason: "bad_chain" };

    // Steps 2–5: nonce = sha256(authData ‖ sha256(challenge)) must equal the leaf extension.
    const clientDataHash = sha256(Buffer.from(req.challenge, "utf8"));
    const nonce = sha256(authData, clientDataHash);
    try {
      const ext = findExtension(chain.leaf.raw, OID_APPLE_NONCE_HEX);
      if (!ext || !eq(parseAppleNonceExtension(ext), nonce)) {
        return { ok: false, reason: "bad_nonce" };
      }
    } catch {
      return { ok: false, reason: "malformed" };
    }

    // Step 6: key id = sha256(uncompressed public key point).
    const jwk = chain.leaf.publicKey.export({ format: "jwk" });
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) {
      return { ok: false, reason: "bad_key_id" };
    }
    const point = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]);
    if (b64uEncode(sha256(point)) !== keyId) return { ok: false, reason: "bad_key_id" };

    // Steps 7–9: RP ID, counter 0, AAGUID, credentialId = key id.
    const ad = parseAuthData(authData);
    if (!ad || authData.length < 55) return { ok: false, reason: "malformed" };
    if (!eq(ad.rpIdHash, this.rpIdHash)) return { ok: false, reason: "bad_rp_id" };
    if (ad.counter !== 0) return { ok: false, reason: "bad_counter" };
    if (!eq(authData.subarray(37, 53), AAGUID[this.o.environment])) {
      return { ok: false, reason: "bad_aaguid" };
    }
    const credLen = (authData[53] as number) * 256 + (authData[54] as number);
    const credId = authData.subarray(55, 55 + credLen);
    if (credLen !== 32 || b64uEncode(credId) !== keyId) return { ok: false, reason: "bad_key_id" };

    const stored = await this.o.store.insert({
      keyId,
      publicKey: chain.leaf.publicKey.export({ type: "spki", format: "der" }),
      signCount: 0,
      receipt: receipt instanceof Uint8Array ? receipt : null,
    });
    return stored ? { ok: true } : { ok: false, reason: "key_exists" };
  }

  /**
   * Assertion (Apple "Verifying an assertion"). The server recomputes clientDataHash from each
   * nonce it would accept, so the app only sends the key id and the assertion object.
   */
  async verifyAssertion(req: {
    keyId: string;
    assertion: string;
    acceptableChallenges: string[];
  }): Promise<AppAttestResult> {
    const keyId = normalizeKeyId(req.keyId);
    const raw = decodeBase64(req.assertion, MAX_ASSERTION_BYTES);
    if (!keyId || !raw) return { ok: false, reason: "malformed" };
    let obj: unknown;
    try {
      obj = decodeCbor(raw);
    } catch {
      return { ok: false, reason: "malformed" };
    }
    const signature = mapGet(obj, "signature");
    const authData = mapGet(obj, "authenticatorData");
    if (!(signature instanceof Uint8Array) || !(authData instanceof Uint8Array)) {
      return { ok: false, reason: "malformed" };
    }
    const ad = parseAuthData(authData);
    if (!ad) return { ok: false, reason: "malformed" };
    if (!eq(ad.rpIdHash, this.rpIdHash)) return { ok: false, reason: "bad_rp_id" };

    const rec = await this.o.store.get(keyId);
    if (!rec) return { ok: false, reason: "unknown_key" };
    if (ad.counter <= rec.signCount) return { ok: false, reason: "replay" };

    const pub = createPublicKey({ key: Buffer.from(rec.publicKey), format: "der", type: "spki" });
    const signedOk = req.acceptableChallenges.some((c) =>
      cryptoVerify("sha256", sha256(authData, sha256(Buffer.from(c, "utf8"))), pub, signature),
    );
    if (!signedOk) return { ok: false, reason: "bad_signature" };

    // Atomic: two concurrent assertions with the same counter cannot both pass.
    return (await this.o.store.advanceCounter(keyId, ad.counter))
      ? { ok: true }
      : { ok: false, reason: "replay" };
  }

  /** leaf ← intermediate(s) ← a trusted root, all currently valid. Returns the leaf. */
  private verifyChain(der: Uint8Array[]): { leaf: X509Certificate } | null {
    try {
      const certs = der.map((d) => new X509Certificate(Buffer.from(d)));
      const nowMs = this.now();
      const chain = [...certs];
      for (let i = 0; i < chain.length; i++) {
        const c = chain[i] as X509Certificate;
        if (nowMs < c.validFromDate.getTime() || nowMs > c.validToDate.getTime()) return null;
        if (i > 0 && !c.ca) return null; // issuers must be CAs
        const issuer = chain[i + 1];
        if (issuer) {
          if (!c.checkIssued(issuer) || !c.verify(issuer.publicKey)) return null;
        }
      }
      const top = chain[chain.length - 1] as X509Certificate;
      const root = this.roots.find((r) => top.checkIssued(r) && top.verify(r.publicKey));
      if (!root) return null;
      if (nowMs < root.validFromDate.getTime() || nowMs > root.validToDate.getTime()) return null;
      return { leaf: certs[0] as X509Certificate };
    } catch {
      return null;
    }
  }
}
