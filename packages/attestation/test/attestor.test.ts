import { describe, expect, it } from "vitest";
import {
  AppAttestVerifier,
  Attestor,
  acceptableNonces,
  bindingNonce,
  minuteOf,
  PlayIntegrityVerifier,
  REGISTER_SCOPE,
} from "../src/index.ts";
import {
  fakeAppAttest,
  fakeGoogle,
  fakeServiceAccount,
  integrityPayload,
  MemoryAppAttestStore,
} from "../src/testing.ts";

const NOW = Date.now();

describe("binding", () => {
  it("is deterministic, scoped and rolls per minute", () => {
    const m = minuteOf(NOW);
    expect(bindingNonce("r", "ipp", m)).toBe(bindingNonce("r", "ipp", m));
    expect(bindingNonce("r", "ipp", m)).not.toBe(bindingNonce("r2", "ipp", m));
    expect(bindingNonce("r", "ipp", m)).not.toBe(bindingNonce("r", "ipp2", m));
    expect(bindingNonce("r", "ipp", m)).not.toBe(bindingNonce("r", "ipp", m + 1));
    expect(bindingNonce("r", "ipp", m)).toHaveLength(43);
    const older = acceptableNonces("r", "ipp", NOW + 60_000);
    expect(older).toContain(bindingNonce("r", "ipp", m)); // previous minute still accepted
    expect(acceptableNonces("r", "ipp", NOW + 120_000)).not.toContain(bindingNonce("r", "ipp", m));
  });
});

describe("Attestor", () => {
  const google = fakeGoogle(null);
  const { account } = fakeServiceAccount();
  const device = fakeAppAttest({ appId: "T.b" });
  const store = new MemoryAppAttestStore();
  const attestor = new Attestor({
    now: () => NOW,
    playIntegrity: new PlayIntegrityVerifier({
      credentials: account,
      packageName: "p.k",
      fetch: google.fetch,
      now: () => NOW,
    }),
    appAttest: new AppAttestVerifier({
      appId: "T.b",
      environment: "production",
      store,
      rootPem: device.rootPem,
      now: () => NOW,
    }),
  });

  it("android: verified → 'android'; failure → null", async () => {
    const [nonce] = acceptableNonces("r", "ipp", NOW) as [string];
    google.payload = integrityPayload({ packageName: "p.k", nonce, timestampMillis: NOW });
    expect(
      await attestor.verify({ platform: "android", token: "t" }, { rid: "r", ipp: "ipp" }),
    ).toBe("android");
    // token bound to another room → not attested
    expect(
      await attestor.verify({ platform: "android", token: "t" }, { rid: "other", ipp: "ipp" }),
    ).toBeNull();
    google.payload = null;
    expect(
      await attestor.verify({ platform: "android", token: "t" }, { rid: "r", ipp: "ipp" }),
    ).toBeNull();
  });

  it("ios: register then assert; needs keyId", async () => {
    const [reg] = acceptableNonces(REGISTER_SCOPE, "ipp", NOW) as [string];
    expect(
      (
        await attestor.register(
          { keyId: device.keyId, attestation: device.attest(reg), challenge: reg },
          "ipp",
        )
      ).ok,
    ).toBe(true);
    // a challenge issued for another IP is refused before any crypto
    expect(
      await attestor.register(
        { keyId: device.keyId, attestation: device.attest(reg), challenge: reg },
        "other-ip",
      ),
    ).toEqual({ ok: false, reason: "bad_challenge" });
    const [nonce] = acceptableNonces("r", "ipp", NOW) as [string];
    const a = { platform: "ios" as const, token: device.assert(nonce, 1) };
    expect(await attestor.verify(a, { rid: "r", ipp: "ipp" })).toBeNull(); // no keyId
    expect(await attestor.verify({ ...a, keyId: device.keyId }, { rid: "r", ipp: "ipp" })).toBe(
      "ios",
    );
    expect(
      await attestor.verify({ ...a, keyId: device.keyId }, { rid: "r", ipp: "ipp" }),
    ).toBeNull(); // replay
  });

  it("unconfigured platform and over-capacity are 'not attested'", async () => {
    const none = new Attestor({});
    expect(none.enabled).toBe(false);
    expect(
      await none.verify({ platform: "android", token: "t" }, { rid: "r", ipp: "i" }),
    ).toBeNull();
    const full = new Attestor({
      maxInFlight: 0,
      playIntegrity: new PlayIntegrityVerifier({
        credentials: account,
        packageName: "p.k",
        fetch: google.fetch,
      }),
    });
    expect(
      await full.verify({ platform: "android", token: "t" }, { rid: "r", ipp: "i" }),
    ).toBeNull();
  });
});
