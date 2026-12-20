import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import { publicKeyFromJwk } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { buildVectors } from "../scripts/vectors-build.ts";
import {
  type ConnectorContext,
  type ConnectorRequest,
  decide,
  type FrontApiPort,
} from "../src/index.ts";
import vectors from "./vectors/decisions.json" with { type: "json" };

const admissionKeys = new Map(
  vectors.keys.admission.jwks.keys.map((k) => [k.kid, publicKeyFromJwk(k)]),
);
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
      const ports = (c as { ports?: { consume?: string; cancel?: boolean } }).ports ?? {};
      const frontApi: FrontApiPort = {
        async consume(jti) {
          consumed.push(jti);
          return (ports.consume ?? "ok") as "ok" | "already_used" | "unavailable";
        },
        async cancel(rid, qid) {
          cancelled.push({ rid, qid });
          return ports.cancel ?? true;
        },
      };
      const ctx: ConnectorContext = {
        snapshot,
        admissionKeys,
        integrationKeys: vectors.keys.integrationKeys as ConnectorContext["integrationKeys"],
        pepper: Buffer.from(vectors.keys.pepperHex, "hex"),
        nowSec: vectors.nowSec,
        frontApi,
      };
      const decision = await decide(c.request as unknown as ConnectorRequest, ctx);
      const exp = c.expect as { decision: unknown; consumed?: string[]; cancelled?: unknown[] };
      expect(decision).toEqual(exp.decision);
      expect(consumed).toEqual(exp.consumed ?? []);
      expect(cancelled).toEqual(exp.cancelled ?? []);
    });
  }
});
