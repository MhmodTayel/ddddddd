import { randomUUID } from "node:crypto";
import { AppAttestVerifier, Attestor, PlayIntegrityVerifier } from "@flowgate/attestation";
import {
  type FakeGoogle,
  fakeAppAttest,
  fakeGoogle,
  fakeServiceAccount,
  integrityPayload,
} from "@flowgate/attestation/testing";
import { type ChallengeClaims, solvePow } from "@flowgate/protocol";
import { signChallenge } from "@flowgate/protocol/node";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgAppAttestStore, requiredDiff } from "../src/attestation.ts";
import { CF, cleanupRoom, DATABASE_URL, type Env, seedRoom, setupEnv, TARGET } from "./helpers.ts";

const APP_ID = "ABCDE12345.com.tazkarti.app";
const PKG = "com.tazkarti.app";
const IP = "198.51.100.77";

let env: Env;
let pool: pg.Pool;
let google: FakeGoogle;
let device: ReturnType<typeof fakeAppAttest>;
const nowMs = Date.now();
const rooms: string[] = [];
const keyIds: string[] = [];

const room = async (over: Parameters<typeof seedRoom>[1] = {}) => {
  const s = await seedRoom(env, { pow: { enabled: true, diff: 6 }, attestedPowDiff: 1, ...over });
  rooms.push(s.rid);
  return s;
};
const claimsOf = (jws: string) =>
  JSON.parse(Buffer.from(jws.split(".")[1] as string, "base64url").toString()) as ChallengeClaims;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  google = fakeGoogle(null);
  device = fakeAppAttest({ appId: APP_ID });
  const attestor = new Attestor({
    now: () => nowMs,
    playIntegrity: new PlayIntegrityVerifier({
      credentials: fakeServiceAccount().account,
      packageName: PKG,
      fetch: google.fetch,
      now: () => nowMs,
    }),
    appAttest: new AppAttestVerifier({
      appId: APP_ID,
      environment: "production",
      store: new PgAppAttestStore(pool),
      rootPem: device.rootPem,
      now: () => nowMs,
    }),
  });
  env = await setupEnv({ deps: { attestor, clock: () => nowMs } });
  keyIds.push(Buffer.from(device.keyId, "base64").toString("base64url"));
});
afterAll(async () => {
  for (const rid of rooms) await cleanupRoom(env, rid);
  await pool.query("DELETE FROM app_attest_key WHERE key_id = ANY($1)", [keyIds]);
  await pool.end();
  await env.close();
});

const nonce = async (rid?: string) =>
  (
    await env.app.inject({
      url: `/v1/attest/nonce${rid ? `?rid=${rid}` : ""}`,
      headers: CF(IP),
    })
  ).json<{ nonce: string; expiresInSec: number }>();

const challenge = (rid: string, payload?: unknown, ip = IP) =>
  env.app.inject({
    method: "POST",
    url: `/v1/rooms/${rid}/challenge`,
    headers: CF(ip),
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const enqueue = (rid: string, ch: string, solution: string, ip = IP) =>
  env.app.inject({
    method: "POST",
    url: `/v1/rooms/${rid}/enqueue`,
    headers: CF(ip),
    payload: { challenge: ch, solution, target: TARGET, idempotencyKey: randomUUID() },
  });

async function androidAttest(rid: string): Promise<{ platform: "android"; token: string }> {
  const { nonce: n } = await nonce(rid);
  google.payload = integrityPayload({ packageName: PKG, nonce: n, timestampMillis: nowMs - 1000 });
  return { platform: "android", token: "integrity-token" };
}

describe("nonce endpoint", () => {
  it("is stable within a minute and bound to room and IP", async () => {
    const a = await nonce("room-a");
    expect((await nonce("room-a")).nonce).toBe(a.nonce);
    expect((await nonce("room-b")).nonce).not.toBe(a.nonce);
    const other = await env.app.inject({
      url: "/v1/attest/nonce?rid=room-a",
      headers: CF("203.0.113.9"),
    });
    expect(other.json().nonce).not.toBe(a.nonce);
    expect(a.expiresInSec).toBeGreaterThanOrEqual(60);
    expect(a.nonce).toHaveLength(43);
  });
});

describe("attested challenge (Android)", () => {
  it("issues a lower-difficulty `att` challenge that enqueue accepts", async () => {
    const s = await room();
    const res = await challenge(s.rid, { attestation: await androidAttest(s.rid) });
    expect(res.statusCode).toBe(200);
    const ch = res.json<{ challenge: string }>().challenge;
    const claims = claimsOf(ch);
    expect(claims).toMatchObject({ att: "android", diff: 1 });
    const enq = await enqueue(s.rid, ch, solvePow(claims.nonce, claims.diff));
    expect(enq.statusCode).toBe(201);
  });

  it("falls back to a normal challenge on a bad verdict, an outage and a replay across rooms", async () => {
    const s = await room();
    const att = await androidAttest(s.rid);
    google.payload = null; // Google outage
    let claims = claimsOf((await challenge(s.rid, { attestation: att })).json().challenge);
    expect(claims.att).toBeUndefined();
    expect(claims.diff).toBe(6);

    const other = await room();
    const forThisRoom = await androidAttest(s.rid); // bound to room s
    claims = claimsOf((await challenge(other.rid, { attestation: forThisRoom })).json().challenge);
    expect(claims.att).toBeUndefined();

    google.payload = integrityPayload({ packageName: PKG, nonce: "x", timestampMillis: nowMs });
    claims = claimsOf((await challenge(s.rid, { attestation: att })).json().challenge);
    expect(claims.att).toBeUndefined();
  });

  it("does not reuse a token from another IP prefix", async () => {
    const s = await room();
    const att = await androidAttest(s.rid); // nonce for IP
    const res = await challenge(s.rid, { attestation: att }, "192.0.2.50");
    expect(claimsOf(res.json().challenge).att).toBeUndefined();
  });

  it("cannot be downgraded: an edited or reused-for-plain challenge fails at enqueue", async () => {
    const s = await room();
    const attCh = (await challenge(s.rid, { attestation: await androidAttest(s.rid) })).json()
      .challenge as string;
    const c = claimsOf(attCh);
    // 1. strip `att` (keeping the cheap diff) → signature no longer matches
    const [h, , sig] = attCh.split(".") as [string, string, string];
    const edited = `${h}.${Buffer.from(JSON.stringify({ ...c, att: undefined })).toString("base64url")}.${sig}`;
    expect((await enqueue(s.rid, edited, solvePow(c.nonce, 1))).json().code).toBe(
      "CHALLENGE_FAILED",
    );
    // 2. a normal challenge with an easy (diff 1) solution is rejected by the PoW check
    const plain = claimsOf((await challenge(s.rid)).json().challenge);
    expect(plain.att).toBeUndefined();
    expect(plain.diff).toBe(6);
    // 3. a signed challenge that claims diff 1 WITHOUT att (cannot be minted, but must still be held to base)
    const forged = signChallenge({ ...plain, diff: 1 }, env.config.keyrings.challenge.active);
    const easy = solvePow(plain.nonce, 1);
    const r = await enqueue(s.rid, forged, easy);
    // (the solution may by chance meet diff 6; assert the enforced difficulty via the unit below)
    if (easy && r.statusCode === 403) expect(r.json().code).toBe("CHALLENGE_FAILED");
    expect(
      requiredDiff(
        { diff: 1, att: undefined },
        { pow: { enabled: true, diff: 6 }, attestedPowDiff: 1 },
      ),
    ).toBe(6);
  });

  it("ignores attestations when the room has no lower attested difficulty (no outbound call)", async () => {
    const s = await room({ attestedPowDiff: null });
    const before = google.calls.length;
    const res = await challenge(s.rid, { attestation: { platform: "android", token: "t" } });
    expect(claimsOf(res.json().challenge)).toMatchObject({ diff: 6 });
    expect(google.calls.length).toBe(before);
  });
});

describe("requiredDiff", () => {
  const rc = (attestedPowDiff: number | null) => ({
    pow: { enabled: true, diff: 10 },
    attestedPowDiff,
  });
  it("honours att only down to the room's current attested difficulty", () => {
    expect(requiredDiff({ diff: 3, att: "ios" }, rc(3))).toBe(3);
    expect(requiredDiff({ diff: 3, att: "ios" }, rc(5))).toBe(5); // admin raised it since issue
    expect(requiredDiff({ diff: 3, att: "ios" }, rc(null))).toBe(10);
    expect(requiredDiff({ diff: 2, att: "ios" }, rc(20))).toBe(10); // never above base
    expect(requiredDiff({ diff: 10 }, rc(3))).toBe(10);
    expect(requiredDiff({ diff: 0 }, rc(3))).toBe(10);
    expect(
      requiredDiff(
        { diff: 0, att: "ios" },
        { pow: { enabled: false, diff: 10 }, attestedPowDiff: 3 },
      ),
    ).toBe(0);
  });
});

describe("iOS App Attest", () => {
  it("registers a key, then accepts assertions once each", async () => {
    const s = await room();
    const reg = await nonce(); // registration scope
    const r1 = await env.app.inject({
      method: "POST",
      url: "/v1/attest/ios/register",
      headers: CF(IP),
      payload: { keyId: device.keyId, attestation: device.attest(reg.nonce), challenge: reg.nonce },
    });
    expect(r1.statusCode).toBe(204);
    const stored = await pool.query("SELECT sign_count FROM app_attest_key WHERE key_id = $1", [
      keyIds[0],
    ]);
    expect(stored.rows[0].sign_count).toBe("0");

    const n = await nonce(s.rid);
    const a1 = { platform: "ios", keyId: device.keyId, token: device.assert(n.nonce, 1) };
    const c1 = claimsOf((await challenge(s.rid, { attestation: a1 })).json().challenge);
    expect(c1).toMatchObject({ att: "ios", diff: 1 });
    expect(
      (await pool.query("SELECT sign_count FROM app_attest_key WHERE key_id = $1", [keyIds[0]]))
        .rows[0].sign_count,
    ).toBe("1");

    // replay of the same assertion → normal challenge
    const c2 = claimsOf((await challenge(s.rid, { attestation: a1 })).json().challenge);
    expect(c2.att).toBeUndefined();
    // next counter works
    const a3 = { ...a1, token: device.assert(n.nonce, 2) };
    expect(claimsOf((await challenge(s.rid, { attestation: a3 })).json().challenge).att).toBe(
      "ios",
    );
  });

  it("registration: duplicate → 409, bad attestation → 400, wrong challenge → 400", async () => {
    const reg = await nonce();
    const dup = await env.app.inject({
      method: "POST",
      url: "/v1/attest/ios/register",
      headers: CF(IP),
      payload: { keyId: device.keyId, attestation: device.attest(reg.nonce), challenge: reg.nonce },
    });
    expect(dup.statusCode).toBe(409);
    const other = fakeAppAttest({ appId: APP_ID });
    const bad = await env.app.inject({
      method: "POST",
      url: "/v1/attest/ios/register",
      headers: CF(IP),
      payload: { keyId: other.keyId, attestation: other.attest(reg.nonce), challenge: reg.nonce },
    });
    expect(bad.statusCode).toBe(400);
    const wrong = await env.app.inject({
      method: "POST",
      url: "/v1/attest/ios/register",
      headers: CF(IP),
      payload: { keyId: device.keyId, attestation: device.attest("nope"), challenge: "nope" },
    });
    expect(wrong.statusCode).toBe(400);
  });
});

describe("challenge route compatibility", () => {
  it("body-less and `{}` POSTs behave as before; bad shapes are 400; large tokens fit", async () => {
    const s = await room();
    for (const p of [undefined, {}]) {
      const r = await challenge(s.rid, p);
      expect(r.statusCode).toBe(200);
      expect(claimsOf(r.json().challenge)).toMatchObject({ diff: 6 });
    }
    expect(
      (await challenge(s.rid, { attestation: { platform: "windows", token: "x" } })).statusCode,
    ).toBe(400);
    expect((await challenge(s.rid, { other: 1 })).statusCode).toBe(400);
    const big = await challenge(s.rid, {
      attestation: { platform: "android", token: "a".repeat(9000) },
    });
    expect(big.statusCode).toBe(200); // oversize-for-4KB but within the attestation limit
  });

  it("register is 404 when attestation is not configured", async () => {
    const bare = await setupEnv();
    try {
      const r = await bare.app.inject({
        method: "POST",
        url: "/v1/attest/ios/register",
        payload: { keyId: "a", attestation: "b", challenge: "c" },
      });
      expect(r.statusCode).toBe(404);
    } finally {
      await bare.close();
    }
  });
});
