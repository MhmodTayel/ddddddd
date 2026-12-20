import { readFileSync } from "node:fs";
import {
  backoffDelayMs,
  computePosition,
  nextPollDelayMs,
  powDigest,
  type RoomStateDoc,
  solvePow,
} from "@flowgate/protocol";
import { leadingZeroBits } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { buildVectors } from "../scripts/vectors-build.ts";
import {
  evaluateQueue,
  importJwks,
  parseQueueRequired,
  resolveSortKey,
  verifyJwsWeb,
} from "../src/index.ts";

const load = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../vectors/${name}`, import.meta.url), "utf8")) as T;

describe("vectors are current", () => {
  it("files match the generator (run `pnpm --filter @flowgate/client-reference vectors`)", () => {
    const v = buildVectors();
    for (const [name, body] of Object.entries(v.files)) {
      const onDisk = load<Record<string, unknown>>(name);
      expect({ ...onDisk, description: undefined, constants: undefined }).toEqual({
        ...JSON.parse(JSON.stringify(body)),
        description: undefined,
        constants: undefined,
      });
    }
  });
});

describe("the reference client passes the vectors", () => {
  it("JWS verification", async () => {
    const v = load<{
      jwks: Parameters<typeof importJwks>[0];
      nowSec: number;
      cases: {
        name: string;
        kind: "ticket" | "state";
        token: string;
        ok: boolean;
        claims?: unknown;
        error?: string;
      }[];
    }>("jws-verification.json");
    const keys = await importJwks(v.jwks);
    const typ = { ticket: "flowgate-ticket+jws", state: "flowgate-state+jws" } as const;
    for (const c of v.cases) {
      const run = verifyJwsWeb(c.token, typ[c.kind], keys, v.nowSec);
      if (c.ok) expect(await run, c.name).toEqual(c.claims);
      else await expect(run, c.name).rejects.toMatchObject({ code: c.error });
    }
  });

  it("ke decryption with the reveal key", async () => {
    const v = load<{ revealKey: string; cases: { k: number; ke: string }[] }>("ke.json");
    for (const c of v.cases) {
      expect(await resolveSortKey({ ke: c.ke }, { revealKey: v.revealKey })).toBe(c.k);
    }
    expect(await resolveSortKey({ ke: v.cases[0]?.ke }, { revealKey: null })).toBeNull();
    expect(await resolveSortKey({ k: 7 }, { revealKey: null })).toBe(7);
  });

  it("eligibility, users ahead, ETA and status", () => {
    const v = load<{
      cases: {
        name: string;
        k: number | null;
        state: RoomStateDoc;
        ticketExp: number;
        nowMs: number;
        position: unknown;
        status: unknown;
      }[];
    }>("eligibility.json");
    for (const c of v.cases) {
      if (c.k !== null) expect(computePosition(c.k, c.state), c.name).toEqual(c.position);
      expect(
        evaluateQueue({ ticketExp: c.ticketExp, k: c.k, state: c.state, nowMs: c.nowMs }),
        c.name,
      ).toEqual(c.status);
    }
  });

  it("proof of work", () => {
    const v = load<{
      cases: {
        nonce: string;
        diff: number;
        solution: string;
        digestHex: string;
        leadingZeroBits: number;
        notSolutions: string[];
      }[];
    }>("pow.json");
    for (const c of v.cases) {
      expect(solvePow(c.nonce, c.diff)).toBe(c.solution);
      const d = powDigest(c.nonce, c.solution);
      expect(Buffer.from(d).toString("hex")).toBe(c.digestHex);
      expect(leadingZeroBits(d)).toBe(c.leadingZeroBits);
      expect(leadingZeroBits(d)).toBeGreaterThanOrEqual(c.diff);
    }
  });

  it("native-queue response parsing", () => {
    const v = load<{
      cases: {
        name: string;
        status: number;
        headers: Record<string, string>;
        body: unknown;
        expect: unknown;
      }[];
    }>("native-queue.json");
    for (const c of v.cases) {
      const lower = Object.fromEntries(
        Object.entries(c.headers).map(([k, val]) => [k.toLowerCase(), val]),
      );
      const r = parseQueueRequired(c.status, (n) => lower[n.toLowerCase()], c.body);
      expect(r, c.name).toEqual(c.expect);
    }
  });

  it("polling schedule", () => {
    const v = load<{
      nextPollDelayMs: { pollAfterSec: number; random: number; ms: number }[];
      backoffDelayMs: { failures: number; random: number; ms: number }[];
    }>("polling.json");
    for (const c of v.nextPollDelayMs)
      expect(nextPollDelayMs(c.pollAfterSec, () => c.random)).toBe(c.ms);
    for (const c of v.backoffDelayMs) expect(backoffDelayMs(c.failures, () => c.random)).toBe(c.ms);
  });
});
