import { readFileSync } from "node:fs";
import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  type ConnectorContext,
  type ConnectorRequest,
  decideDetailed,
  isRealQid,
  outcomeFor,
  QID_PATTERN,
} from "../src/index.ts";
import vectors from "./vectors/decisions.json" with { type: "json" };

const snapshot = vectors.snapshot as unknown as IntegrationConfigSnapshot;
const ctx = (over: Partial<ConnectorContext> = {}): ConnectorContext => ({
  snapshot,
  admissionKeys: new Map(),
  integrationKeys: vectors.keys.integrationKeys as ConnectorContext["integrationKeys"],
  pepper: "p",
  nowSec: vectors.nowSec,
  frontApi: {
    consume: async () => "ok",
    cancel: async () => true,
    tryPass: async () => ({ kind: "error", reason: "timeout" }),
  },
  ...over,
});
const nav = (url: string): ConnectorRequest => ({
  method: "GET",
  url,
  headers: {},
  cookies: {},
  isNavigation: true,
});

describe("QID pattern", () => {
  it("matches the event-bridge's QID regex", () => {
    const src = readFileSync(
      new URL("../../../services/event-bridge/src/messages.ts", import.meta.url),
      "utf8",
    );
    const m = /const QID = (\/.*\/);/.exec(src);
    expect(m?.[1]).toBe(String(QID_PATTERN));
  });
  it("accepts real queue ids and rejects pseudo ones", () => {
    expect(isRealQid("Q7mK2xT9bVwL4nR8sD1fGh")).toBe(true);
    expect(isRealQid("a".repeat(16))).toBe(true);
    expect(isRealQid("a".repeat(64))).toBe(true);
    for (const bad of [
      "timeout",
      "qid-1",
      "a".repeat(15),
      "a".repeat(65),
      "has space 1234567890",
    ]) {
      expect(isRealQid(bad)).toBe(false);
    }
  });
});

describe("visitor on pass decisions", () => {
  it("fail-open try-pass timeout: visitor has reason timeout and no qid", async () => {
    const d = await decideDetailed(nav("https://tazkarti.com/safety/x"), ctx());
    expect(d.reason).toBe("try_pass_timeout_open");
    expect(d.decision).toMatchObject({
      type: "pass",
      visitor: { rid: "match-safety", reason: "timeout", via: "cookie" },
    });
    const v = (d.decision as { visitor: object }).visitor;
    expect(v).not.toHaveProperty("qid");
  });
  it("disabled room and shadow try-pass carry no visitor", async () => {
    const disabled = await decideDetailed(nav("https://tazkarti.com/disabled/x"), ctx());
    expect(disabled.decision).not.toHaveProperty("visitor");
    const shadow = await decideDetailed(
      nav("https://tazkarti.com/safety/x"),
      ctx({ shadow: true }),
    );
    expect(shadow.reason).toBe("would_try_pass");
    expect(shadow.decision).not.toHaveProperty("visitor");
  });
  it("no matching rule is ignore (no visitor)", async () => {
    const d = await decideDetailed(nav("https://tazkarti.com/nothing"), ctx());
    expect(d.decision).toEqual({ type: "ignore" });
  });
  it("every session-backed vector pass has a visitor, qid only for real ids", () => {
    const passes = vectors.cases.filter((c) => c.expect.decision.type === "pass");
    const withVisitor = passes.filter((c) => (c.expect as { visitor?: unknown }).visitor);
    expect(withVisitor.length).toBe(passes.length - 1); // all but the disabled room
    const withQid = withVisitor.filter(
      (c) => (c.expect as { visitor: { qid?: string } }).visitor.qid,
    );
    expect(withQid.length).toBeGreaterThanOrEqual(5);
  });
});

describe("outcomeFor", () => {
  const visitor = {
    rid: "match-1",
    qid: "Q7mK2xT9bVwL4nR8sD1fGh",
    reason: "queue",
    via: "cookie",
  } as const;
  it("carries the visitor of a pass into the continue outcome", () => {
    expect(outcomeFor({ type: "pass", setCookies: [], responseHeaders: {}, visitor })).toEqual({
      kind: "continue",
      headers: {},
      setCookies: [],
      visitor,
    });
  });
  it("omits the visitor key when there is none", () => {
    expect(outcomeFor({ type: "pass", setCookies: [], responseHeaders: {} })).toEqual({
      kind: "continue",
      headers: {},
      setCookies: [],
    });
  });
});
