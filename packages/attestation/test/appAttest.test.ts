import { describe, expect, it } from "vitest";
import {
  AppAttestVerifier,
  acceptableNonces,
  normalizeKeyId,
  REGISTER_SCOPE,
} from "../src/index.ts";
import { fakeAppAttest, MemoryAppAttestStore } from "../src/testing.ts";

const APP = "TEAM123456.com.tazkarti.app";
const IPP = "ipp-test";
const NOW = Date.now();

function setup(env: "production" | "development" = "production") {
  const device = fakeAppAttest({ appId: APP, environment: env });
  const store = new MemoryAppAttestStore();
  const v = new AppAttestVerifier({
    appId: APP,
    environment: "production",
    store,
    rootPem: device.rootPem,
    now: () => NOW,
  });
  const [reg] = acceptableNonces(REGISTER_SCOPE, IPP, NOW) as [string];
  const [room] = acceptableNonces("room-1", IPP, NOW) as [string];
  return { device, store, v, reg, room };
}

describe("App Attest registration", () => {
  it("accepts a valid attestation and stores the key with counter 0", async () => {
    const { device, store, v, reg } = setup();
    const r = await v.register({
      keyId: device.keyId,
      attestation: device.attest(reg),
      challenge: reg,
    });
    expect(r).toEqual({ ok: true });
    const rec = await store.get(normalizeKeyId(device.keyId) as string);
    expect(rec?.signCount).toBe(0);
    expect(rec?.publicKey.length).toBeGreaterThan(60);
  });

  it("rejects a second registration of the same key", async () => {
    const { device, v, reg } = setup();
    const req = { keyId: device.keyId, attestation: device.attest(reg), challenge: reg };
    await v.register(req);
    expect(await v.register(req)).toEqual({ ok: false, reason: "key_exists" });
  });

  it("rejects a chain that does not lead to the trusted root", async () => {
    const { device, v, reg } = setup();
    const other = fakeAppAttest({ appId: APP });
    const att = other.attest(reg); // signed by a different fake CA
    expect(await v.register({ keyId: other.keyId, attestation: att, challenge: reg })).toEqual({
      ok: false,
      reason: "bad_chain",
    });
    expect(device.keyId).not.toBe(other.keyId);
  });

  it("rejects the real Apple root when the chain is fake (default root)", async () => {
    const device = fakeAppAttest({ appId: APP });
    const v = new AppAttestVerifier({
      appId: APP,
      environment: "production",
      store: new MemoryAppAttestStore(),
      now: () => NOW,
    });
    const [reg] = acceptableNonces(REGISTER_SCOPE, IPP, NOW) as [string];
    expect(
      await v.register({ keyId: device.keyId, attestation: device.attest(reg), challenge: reg }),
    ).toEqual({
      ok: false,
      reason: "bad_chain",
    });
  });

  it("rejects a different challenge (nonce mismatch)", async () => {
    const { device, v, reg } = setup();
    const r = await v.register({
      keyId: device.keyId,
      attestation: device.attest(reg),
      challenge: `${reg}x`,
    });
    expect(r).toEqual({ ok: false, reason: "bad_nonce" });
  });

  it("rejects wrong RP ID (another app)", async () => {
    const { device, v, reg } = setup();
    const r = await v.register({
      keyId: device.keyId,
      attestation: device.attest(reg, { rpId: "OTHER.app" }),
      challenge: reg,
    });
    expect(r).toEqual({ ok: false, reason: "bad_rp_id" });
  });

  it("rejects a non-zero counter", async () => {
    const { device, v, reg } = setup();
    const r = await v.register({
      keyId: device.keyId,
      attestation: device.attest(reg, { counter: 1 }),
      challenge: reg,
    });
    expect(r).toEqual({ ok: false, reason: "bad_counter" });
  });

  it("rejects a development key in production and accepts it in development", async () => {
    const { device, v, reg } = setup("development");
    const r = await v.register({
      keyId: device.keyId,
      attestation: device.attest(reg),
      challenge: reg,
    });
    expect(r).toEqual({ ok: false, reason: "bad_aaguid" });
    const dev = new AppAttestVerifier({
      appId: APP,
      environment: "development",
      store: new MemoryAppAttestStore(),
      rootPem: device.rootPem,
      now: () => NOW,
    });
    expect(
      await dev.register({ keyId: device.keyId, attestation: device.attest(reg), challenge: reg }),
    ).toEqual({ ok: true });
  });

  it("rejects a key id that does not match the certificate key", async () => {
    const { device, v, reg } = setup();
    const r = await v.register({
      keyId: Buffer.alloc(32, 7).toString("base64"),
      attestation: device.attest(reg),
      challenge: reg,
    });
    expect(r).toEqual({ ok: false, reason: "bad_key_id" });
  });

  it("rejects expired certificates", async () => {
    const { device, store, reg } = setup();
    const late = new AppAttestVerifier({
      appId: APP,
      environment: "production",
      store,
      rootPem: device.rootPem,
      now: () => NOW + 400 * 86_400_000,
    });
    expect(
      await late.register({ keyId: device.keyId, attestation: device.attest(reg), challenge: reg }),
    ).toEqual({ ok: false, reason: "bad_chain" });
  });

  it("rejects garbage", async () => {
    const { device, v, reg } = setup();
    for (const attestation of ["", "AAAA", "!!!", Buffer.from("not cbor").toString("base64")]) {
      const r = await v.register({ keyId: device.keyId, attestation, challenge: reg });
      expect(r.ok).toBe(false);
    }
  });
});

describe("App Attest assertions", () => {
  async function registered() {
    const s = setup();
    await s.v.register({
      keyId: s.device.keyId,
      attestation: s.device.attest(s.reg),
      challenge: s.reg,
    });
    return s;
  }

  it("accepts increasing counters and rejects replays", async () => {
    const { device, v, room, store } = await registered();
    const a1 = device.assert(room, 1);
    expect(
      await v.verifyAssertion({ keyId: device.keyId, assertion: a1, acceptableChallenges: [room] }),
    ).toEqual({ ok: true });
    expect(
      await v.verifyAssertion({ keyId: device.keyId, assertion: a1, acceptableChallenges: [room] }),
    ).toEqual({ ok: false, reason: "replay" });
    expect(
      await v.verifyAssertion({
        keyId: device.keyId,
        assertion: device.assert(room, 5),
        acceptableChallenges: [room],
      }),
    ).toEqual({ ok: true });
    expect((await store.get(normalizeKeyId(device.keyId) as string))?.signCount).toBe(5);
    // lower than stored
    expect(
      await v.verifyAssertion({
        keyId: device.keyId,
        assertion: device.assert(room, 3),
        acceptableChallenges: [room],
      }),
    ).toEqual({ ok: false, reason: "replay" });
  });

  it("concurrent assertions with the same counter: exactly one wins", async () => {
    const { device, v, room } = await registered();
    const a = device.assert(room, 9);
    const rs = await Promise.all(
      Array.from({ length: 8 }, () =>
        v.verifyAssertion({ keyId: device.keyId, assertion: a, acceptableChallenges: [room] }),
      ),
    );
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
  });

  it("rejects a signature over a different challenge / bad signature / wrong RP / unknown key", async () => {
    const { device, v, room } = await registered();
    const ok = (r: { ok: boolean }) => r.ok;
    expect(
      ok(
        await v.verifyAssertion({
          keyId: device.keyId,
          assertion: device.assert("other", 1),
          acceptableChallenges: [room],
        }),
      ),
    ).toBe(false);
    expect(
      await v.verifyAssertion({
        keyId: device.keyId,
        assertion: device.assert(room, 1, { badSig: true }),
        acceptableChallenges: [room],
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
    expect(
      await v.verifyAssertion({
        keyId: device.keyId,
        assertion: device.assert(room, 1, { rpId: "X.y" }),
        acceptableChallenges: [room],
      }),
    ).toEqual({ ok: false, reason: "bad_rp_id" });
    expect(
      await v.verifyAssertion({
        keyId: Buffer.alloc(32, 1).toString("base64"),
        assertion: device.assert(room, 1),
        acceptableChallenges: [room],
      }),
    ).toEqual({ ok: false, reason: "unknown_key" });
    // a failed signature must not burn the counter
    expect(
      await v.verifyAssertion({
        keyId: device.keyId,
        assertion: device.assert(room, 1),
        acceptableChallenges: [room],
      }),
    ).toEqual({ ok: true });
  });
});
