import type { IntegrationConfigSnapshot, TryPassRequest } from "@flowgate/protocol";
import { hashIpPrefix, publicKeyFromJwk, verifyIdentityHandoff } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { buildVectors } from "../scripts/vectors-build.ts";
import {
  type ConnectorContext,
  type ConnectorRequest,
  createTryPassMemory,
  type Decision,
  decide,
  type FrontApiPort,
} from "../src/index.ts";
import vectors from "./vectors/decisions.json" with { type: "json" };

const admissionKeys = new Map(
  vectors.keys.admission.jwks.keys.map((k) => [k.kid, publicKeyFromJwk(k)]),
);
type VectorTryPass =
  | { result: "pass"; admissionToken: string }
  | { result: "queue" }
  | { result: "timeout" }
  | { result: "http"; status: number }
  | { result: "network" }
  | { result: "bad_response" };
const snapshot = vectors.snapshot as unknown as IntegrationConfigSnapshot;

describe("decision conformance vectors", () => {
  it("has at least 25 cases and is up to date with the generator", () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(25);
    expect(JSON.parse(JSON.stringify(buildVectors()))).toEqual(vectors);
  });

  for (const c of vectors.cases) {
    it(c.name, async () => {
      const consumed: string[] = [];
      const cancelled: Array<{ rid: string; qid: string }> = [];
      const ports =
        (c as { ports?: { consume?: string; cancel?: boolean; tryPass?: VectorTryPass } }).ports ??
        {};
      const tryPassCalls: Array<{ rid: string; body: TryPassRequest; timeoutMs: number }> = [];
      const frontApi: FrontApiPort = {
        async consume(jti) {
          consumed.push(jti);
          return (ports.consume ?? "ok") as "ok" | "already_used" | "unavailable";
        },
        async cancel(rid, qid) {
          cancelled.push({ rid, qid });
          return ports.cancel ?? true;
        },
        async tryPass(rid, body, timeoutMs) {
          tryPassCalls.push({ rid, body, timeoutMs });
          const p = ports.tryPass;
          if (p?.result === "pass") return { kind: "pass", admissionToken: p.admissionToken };
          if (p?.result === "queue") return { kind: "queue", queueUrl: "ignored" };
          if (p?.result === "http") return { kind: "error", reason: "http", status: p.status };
          if (p?.result === "network") return { kind: "error", reason: "network" };
          if (p?.result === "bad_response") return { kind: "error", reason: "bad_response" };
          return { kind: "error", reason: "timeout" };
        },
      };
      const ctx: ConnectorContext = {
        snapshot,
        admissionKeys,
        integrationKeys: vectors.keys.integrationKeys as ConnectorContext["integrationKeys"],
        pepper: Buffer.from(vectors.keys.pepperHex, "hex"),
        nowSec: vectors.nowSec,
        frontApi,
        tryPassMemory: createTryPassMemory(),
      };
      const mem = (c as { memory?: { rid: string; answer: "pass" | "queue"; ageSec: number } })
        .memory;
      if (mem) ctx.tryPassMemory?.set(mem.rid, mem.answer, vectors.nowSec - mem.ageSec);
      const decision = await decide(c.request as unknown as ConnectorRequest, ctx);
      const exp = c.expect as {
        decision: unknown;
        consumed?: string[];
        cancelled?: unknown[];
        tryPass?: Array<{ rid: string; url: string; ua: string; idh?: string }>;
        visitor?: unknown;
      };
      const { visitor, ...rest } = decision as Decision & { visitor?: unknown };
      expect(rest).toEqual(exp.decision);
      expect(visitor).toEqual(exp.visitor);
      expect(
        tryPassCalls.map(({ rid, body }) => ({
          rid,
          url: body.url,
          ua: body.ua,
          ...(body.idh ? { idh: body.idh } : {}),
        })),
      ).toEqual(exp.tryPass ?? []);
      for (const call of tryPassCalls) {
        const ip = (c.request as { ip?: string }).ip;
        expect(call.body.clientIpHash).toBe(ip ? hashIpPrefix(ctx.pepper, ip) : "unknown");
        expect(call.timeoutMs).toBe(500);
      }
      expect(consumed).toEqual(exp.consumed ?? []);
      expect(cancelled).toEqual(exp.cancelled ?? []);
    });
  }
});

describe("identity hand-off conformance vectors", () => {
  const { keys, cases } = vectors.identityHandoff;
  const keyMap = new Map([[keys.iid, keys.keys as ConnectorContext["integrationKeys"]]]);
  for (const c of cases) {
    it(c.name, () => {
      expect(
        verifyIdentityHandoff(c.token, { keys: keyMap, rid: c.rid, nowSec: vectors.nowSec }),
      ).toEqual(c.expect);
    });
  }
});
