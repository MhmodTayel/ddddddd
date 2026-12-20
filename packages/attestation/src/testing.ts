/**
 * Test fixtures: a fake App Attest device (CA chain, attestation and assertion objects), an
 * in-memory key store and a fake Google Play Integrity API. Not for production use.
 */
import { createHash, createSign, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import type { AppAttestKeyRecord, AppAttestStore } from "./appAttest.ts";
import { encodeCbor } from "./cbor.ts";
import type { ServiceAccount } from "./playIntegrity.ts";

// ---------- minimal DER writer ----------
const len = (n: number): number[] => {
  if (n < 128) return [n];
  const b: number[] = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) b.unshift(x & 255);
  return [0x80 | b.length, ...b];
};
const der = (tag: number, ...parts: Uint8Array[]): Uint8Array => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...len(body.length)]), body]);
};
const seq = (...p: Uint8Array[]) => der(0x30, ...p);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const cnName = (cn: string) =>
  seq(der(0x31, seq(oid("550403"), der(0x0c, Buffer.from(cn, "utf8")))));
const utcTime = (d: Date) =>
  der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`, "ascii"));
const ECDSA_SHA256 = seq(oid("2a8648ce3d040302"));

export interface FakeCert {
  der: Buffer;
  pem: string;
  key: { publicKey: KeyObject; privateKey: KeyObject };
}

function makeCert(o: {
  subject: string;
  issuer: string;
  key: { publicKey: KeyObject; privateKey: KeyObject };
  signer: KeyObject;
  ca: boolean;
  notBefore: Date;
  notAfter: Date;
  nonce?: Uint8Array;
}): FakeCert {
  const exts: Uint8Array[] = [
    seq(
      oid("551d13"),
      der(0x01, Buffer.from([0xff])),
      der(0x04, seq(...(o.ca ? [der(0x01, Buffer.from([0xff]))] : []))),
    ),
  ];
  if (o.nonce) {
    const value = seq(der(0xa1, der(0x04, o.nonce)));
    exts.push(seq(oid("2a864886f763640802"), der(0x04, value)));
  }
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1, ...Buffer.from(o.subject).subarray(0, 4)])),
    ECDSA_SHA256,
    cnName(o.issuer),
    seq(utcTime(o.notBefore), utcTime(o.notAfter)),
    cnName(o.subject),
    o.key.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...exts)),
  );
  const sig = sign("sha256", tbs, o.signer);
  const cert = Buffer.from(seq(tbs, ECDSA_SHA256, der(0x03, Buffer.from([0]), sig)));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END CERTIFICATE-----\n`;
  return { der: cert, pem, key: o.key };
}

const ec = (curve: "P-256" | "P-384" = "P-256") => generateKeyPairSync("ec", { namedCurve: curve });
const sha256 = (...p: Uint8Array[]) => {
  const h = createHash("sha256");
  for (const x of p) h.update(x);
  return h.digest();
};

export class MemoryAppAttestStore implements AppAttestStore {
  readonly keys = new Map<string, AppAttestKeyRecord>();
  async insert(rec: AppAttestKeyRecord & { receipt: Uint8Array | null }): Promise<boolean> {
    if (this.keys.has(rec.keyId)) return false;
    this.keys.set(rec.keyId, {
      keyId: rec.keyId,
      publicKey: rec.publicKey,
      signCount: rec.signCount,
    });
    return true;
  }
  async get(keyId: string) {
    return this.keys.get(keyId) ?? null;
  }
  async advanceCounter(keyId: string, next: number): Promise<boolean> {
    const k = this.keys.get(keyId);
    if (!k || next <= k.signCount) return false;
    k.signCount = next;
    return true;
  }
}

export interface FakeAppAttestOptions {
  appId: string;
  environment?: "production" | "development";
  now?: Date;
}

/** A fake Apple CA chain plus a fake device that attests a key and signs assertions with it. */
export function fakeAppAttest(o: FakeAppAttestOptions) {
  const now = o.now ?? new Date();
  const day = 86_400_000;
  const rootKey = ec("P-384");
  const root = makeCert({
    subject: "Fake App Attestation Root",
    issuer: "Fake App Attestation Root",
    key: rootKey,
    signer: rootKey.privateKey,
    ca: true,
    notBefore: new Date(+now - day),
    notAfter: new Date(+now + 365 * day),
  });
  const interKey = ec("P-384");
  const inter = makeCert({
    subject: "Fake App Attestation CA 1",
    issuer: "Fake App Attestation Root",
    key: interKey,
    signer: rootKey.privateKey,
    ca: true,
    notBefore: new Date(+now - day),
    notAfter: new Date(+now + 30 * day),
  });
  const deviceKey = ec("P-256");
  const jwk = deviceKey.publicKey.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x as string, "base64url"),
    Buffer.from(jwk.y as string, "base64url"),
  ]);
  const keyIdRaw = sha256(point);
  const keyId = keyIdRaw.toString("base64"); // iOS hands out standard base64
  const aaguid =
    (o.environment ?? "production") === "production"
      ? Buffer.from("appattest\0\0\0\0\0\0\0", "latin1")
      : Buffer.from("appattestdevelop", "latin1");

  const authData = (counter: number, withCred: boolean, rpId = o.appId) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(counter);
    const base = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([withCred ? 0x40 : 0]), c]);
    if (!withCred) return base;
    const credLen = Buffer.from([0, 32]);
    // The COSE key is not interpreted by the verifier; include a plausible stub.
    const cose = encodeCbor(
      new Map([
        [1, 2],
        [3, -7],
        [-1, 1],
      ]),
    );
    return Buffer.concat([base, aaguid, credLen, keyIdRaw, cose]);
  };

  return {
    rootPem: root.pem,
    keyId,
    /** Builds the attestation object for `challenge` (the nonce string used as clientData). */
    attest(
      challenge: string,
      over: { rpId?: string; counter?: number; leafNonce?: Buffer; leafKey?: boolean } = {},
    ): string {
      const ad = authData(over.counter ?? 0, true, over.rpId);
      const nonce = over.leafNonce ?? sha256(ad, sha256(Buffer.from(challenge)));
      const leaf = makeCert({
        subject: "Fake credential",
        issuer: "Fake App Attestation CA 1",
        key: over.leafKey ? ec("P-256") : deviceKey,
        signer: interKey.privateKey,
        ca: false,
        notBefore: new Date(+now - day),
        notAfter: new Date(+now + day),
        nonce,
      });
      const obj = new Map<string, unknown>([
        ["fmt", "apple-appattest"],
        [
          "attStmt",
          new Map<string, unknown>([
            ["x5c", [leaf.der, inter.der]],
            ["receipt", Buffer.from("receipt")],
          ]),
        ],
        ["authData", ad],
      ]);
      return Buffer.from(encodeCbor(obj as never)).toString("base64");
    },
    /** Builds an assertion (CBOR) over `challenge` with the given counter. */
    assert(
      challenge: string,
      counter: number,
      over: { rpId?: string; badSig?: boolean } = {},
    ): string {
      const ad = authData(counter, false, over.rpId);
      const nonce = sha256(ad, sha256(Buffer.from(challenge)));
      const signer = createSign("sha256").update(nonce);
      let signature = signer.sign(deviceKey.privateKey);
      if (over.badSig) signature = Buffer.from(signature.map((b, i) => (i === 10 ? b ^ 1 : b)));
      return Buffer.from(
        encodeCbor(
          new Map<string, unknown>([
            ["signature", signature],
            ["authenticatorData", ad],
          ]) as never,
        ),
      ).toString("base64");
    },
  };
}

// ---------- fake Google Play Integrity ----------
export function fakeServiceAccount(): { account: ServiceAccount; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    account: {
      client_email: "flowgate@test.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      token_uri: "https://oauth2.test/token",
    },
    publicKey,
  };
}

export interface FakeGoogle {
  fetch: typeof fetch;
  calls: { url: string; body: string }[];
  /** Set to change what decodeIntegrityToken returns (null → HTTP 500). */
  payload: unknown | null;
  hang: boolean;
}

/** Mocks oauth2 token + decodeIntegrityToken. No network. */
export function fakeGoogle(payload: unknown): FakeGoogle {
  const g: FakeGoogle = {
    calls: [],
    payload,
    hang: false,
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      g.calls.push({ url, body: String(init?.body ?? "") });
      if (g.hang) {
        return new Promise((_, rej) => {
          init?.signal?.addEventListener("abort", () =>
            rej(new DOMException("aborted", "TimeoutError")),
          );
        });
      }
      if (url === "https://oauth2.test/token") {
        return Response.json({ access_token: "at-1", expires_in: 3600 });
      }
      if (url.includes(":decodeIntegrityToken")) {
        if (g.payload === null) return new Response("boom", { status: 500 });
        return Response.json({ tokenPayloadExternal: g.payload });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  };
  return g;
}

export function integrityPayload(o: {
  packageName: string;
  nonce: string;
  timestampMillis: number;
  app?: string;
  device?: string[];
}) {
  return {
    requestDetails: {
      requestPackageName: o.packageName,
      nonce: o.nonce,
      timestampMillis: String(o.timestampMillis),
    },
    appIntegrity: {
      appRecognitionVerdict: o.app ?? "PLAY_RECOGNIZED",
      packageName: o.packageName,
    },
    deviceIntegrity: { deviceRecognitionVerdict: o.device ?? ["MEETS_DEVICE_INTEGRITY"] },
  };
}
