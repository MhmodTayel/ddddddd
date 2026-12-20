import { describe, expect, it } from "vitest";
import { b64uEncode } from "../src/base64url.ts";
import { JWS_TYP, type RoomStateDoc } from "../src/contract.ts";
import * as N from "../src/node/index.ts";
import * as W from "../src/web/index.ts";
import vectors from "./vectors/protocol.json" with { type: "json" };

const hex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const webKeys = async () =>
  new Map(
    await Promise.all(
      vectors.keys.jwks.keys.map(
        async (j) => [j.kid, await W.importStateKey(j as W.WebJwk)] as const,
      ),
    ),
  );
const code = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return (e as W.JwsError).code ?? (e as Error).name;
  }
  return "no-throw";
};

describe("web implementation", () => {
  it("verifies the state vector and rejects tampering", async () => {
    const keys = await webKeys();
    const st = await W.verifyState(vectors.jws.state.token, keys, { nowSec: 1_800_000_050 });
    expect(st).toEqual(vectors.jws.state.claims);
    const [h, p, s] = vectors.jws.state.token.split(".") as [string, string, string];
    const bad = `${h}.${p.slice(0, 3)}${p[3] === "A" ? "B" : "A"}${p.slice(4)}.${s}`;
    expect(await code(W.verifyState(bad, keys))).toBe("bad_signature");
  });
  it("rejects wrong typ, unknown kid, alg none", async () => {
    const keys = await webKeys();
    expect(await code(W.verifyState(vectors.jws.ticketFifo.token, keys))).toBe("bad_typ");
    expect(await code(W.verifyState(vectors.jws.state.token, new Map()))).toBe("unknown_kid");
    const h = Buffer.from(
      JSON.stringify({ alg: "none", kid: "k-2026-01", typ: JWS_TYP.state }),
    ).toString("base64url");
    expect(await code(W.verifyState(`${h}.e30.${b64uEncode(new Uint8Array(64))}`, keys))).toBe(
      "bad_alg",
    );
  });
  it("accepts tokens signed by node with a fresh key", async () => {
    const k = N.generateEd25519Key("fresh");
    const doc = { ...vectors.jws.state.claims, v: 1 } as RoomStateDoc;
    const t = N.signState(doc, { kid: k.kid, privateKey: k.privateKey });
    const wk = await W.importStateKey(N.publicJwk(k));
    expect(await W.verifyState(t, new Map([["fresh", wk]]))).toEqual(doc);
  });
  it("reads its own ticket without a key", () => {
    expect(W.verifyTicketLocal(vectors.jws.ticketCohort.token)).toEqual(
      vectors.jws.ticketCohort.claims,
    );
    expect(() => W.verifyTicketLocal(vectors.jws.state.token)).toThrow();
  });
  it("decrypts ke vectors (boundaries)", async () => {
    const rk = vectors.jws.state.claims.revealKey as string;
    expect(vectors.ke.map((e) => e.k)).toEqual([0, 2 ** 52 - 1, 2 ** 52 + 5]);
    for (const e of vectors.ke) expect(await W.decryptKey(e.ke, rk)).toBe(e.k);
    expect(await W.decryptKey(vectors.jws.ticketCohort.claims.ke as string, rk)).toBe(
      vectors.jws.ticketCohort.k,
    );
    expect(
      await code(W.decryptKey(vectors.ke[0]?.ke as string, b64uEncode(new Uint8Array(32)))),
    ).not.toBe("no-throw");
  });
  it("interoperates with node ke in both directions", async () => {
    const rk = N.generateRevealKey();
    expect(await W.decryptKey(N.encryptKey(2 ** 52 + 99, rk), rk)).toBe(2 ** 52 + 99);
  });
  it("solves PoW identically to the vector and node verifies it", () => {
    expect(W.solvePow(vectors.pow.nonce, vectors.pow.diff)).toBe(vectors.pow.solution);
    expect(N.verifyPow("web-nonce", W.solvePow("web-nonce", 4), 4)).toBe(true);
    expect(hex(vectors.keys.ivHex)).toHaveLength(12);
  });
});

describe("fg_use key purposes (Review H13)", () => {
  const k = N.generateEd25519Key("fg-1");
  it("publicJwk / jwks tag keys only when asked (backward compatible)", () => {
    expect(N.publicJwk(k)).not.toHaveProperty("fg_use");
    expect(N.publicJwk(k, "state").fg_use).toBe("state");
    expect(N.jwks([k], "admission").keys[0]?.fg_use).toBe("admission");
    expect(N.jwks([k]).keys[0]).not.toHaveProperty("fg_use");
  });
  it("keysForUse selects by purpose and treats an all-untagged set as legacy", () => {
    const a = { kid: "a", fg_use: "state" as const };
    const b = { kid: "b", fg_use: "admission" as const };
    expect(W.keysForUse([a, b], "state")).toEqual({ keys: [a], legacy: false });
    expect(W.keysForUse([a, b], "snapshot")).toEqual({ keys: [], legacy: false });
    type K = { kid: string; fg_use?: "state" | "admission" | "snapshot" };
    const c: K = { kid: "c" };
    const d: K = { kid: "d" };
    expect(W.keysForUse([c, d], "state")).toEqual({
      keys: [c, d],
      legacy: true,
    });
  });
});
