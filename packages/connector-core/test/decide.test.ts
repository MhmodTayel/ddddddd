import type { ConnectorRoomConfig, IntegrationConfigSnapshot } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  type ConnectorContext,
  type ConnectorEvent,
  type ConnectorRequest,
  createTryPassMemory,
  decide,
} from "../src/index.ts";
import vectors from "./vectors/decisions.json" with { type: "json" };

const snapshot = vectors.snapshot as unknown as IntegrationConfigSnapshot;
const events: ConnectorEvent[] = [];
const ctx = (over: Partial<ConnectorContext> = {}): ConnectorContext => ({
  snapshot,
  admissionKeys: new Map(),
  integrationKeys: vectors.keys.integrationKeys as ConnectorContext["integrationKeys"],
  pepper: "p",
  nowSec: vectors.nowSec,
  frontApi: {
    consume: async () => "ok",
    cancel: async () => false,
    tryPass: async () => ({ kind: "error", reason: "network" }),
  },
  onEvent: (e) => events.push(e),
  ...over,
});
const req = (url: string): ConnectorRequest => ({
  method: "GET",
  url,
  headers: {},
  cookies: {},
  isNavigation: true,
});

describe("decide edge cases", () => {
  it("ignores unparsable URLs", async () => {
    expect(await decide(req("not a url"), ctx())).toEqual({ type: "ignore" });
  });
  it("fails closed and reports a rule that points at an unknown room", async () => {
    const s: IntegrationConfigSnapshot = { ...snapshot, rooms: {} };
    await expect(decide(req("https://tazkarti.com/m1/x"), ctx({ snapshot: s }))).rejects.toThrow(
      /missing from the integration snapshot/,
    );
    expect(events).toContainEqual({ type: "unknown_room", rid: "match-1" });
  });
  it("reports rejected tokens, failed cancels and safety-net rooms", async () => {
    events.length = 0;
    await decide(req("https://tazkarti.com/m1/x?flowgate_token=a.b.c"), ctx());
    expect(events[0]).toMatchObject({ type: "token_rejected", rid: "match-1" });
    events.length = 0;
    await decide(
      {
        ...req("https://tazkarti.com/order/done"),
        cookies: {},
      },
      ctx(),
    );
    expect(events).toEqual([]);
  });
  it("reports a failed try-pass with the policy that was applied", async () => {
    events.length = 0;
    await decide(req("https://tazkarti.com/safety/x"), ctx());
    expect(events).toContainEqual({
      type: "try_pass_failed",
      rid: "match-safety",
      reason: "network",
      policy: "open",
    });
    events.length = 0;
    expect(await decide(req("https://tazkarti.com/safety-closed/x"), ctx())).toEqual({
      type: "fail-closed",
    });
    expect(events).toContainEqual({
      type: "try_pass_failed",
      rid: "match-safety-closed",
      reason: "network",
      policy: "closed",
    });
  });
  it("401/403 from try-pass is a loud config error and fails closed (no timeout policy)", async () => {
    events.length = 0;
    const d = await decide(
      req("https://tazkarti.com/safety/x"),
      ctx({
        frontApi: {
          consume: async () => "ok",
          cancel: async () => false,
          tryPass: async () => ({ kind: "error", reason: "http", status: 403 }),
        },
      }),
    );
    expect(d.type).toBe("redirect");
    expect(events).toContainEqual({
      type: "front_api_config_error",
      op: "try-pass",
      status: 403,
      rid: "match-safety",
    });
  });
  it("Review H1: an HTTP answer fails closed and emits try_pass_fail_closed, never try_pass_failed", async () => {
    for (const status of [429, 503, 404]) {
      events.length = 0;
      const d = await decide(
        req("https://tazkarti.com/safety/x"),
        ctx({
          frontApi: {
            consume: async () => "ok",
            cancel: async () => false,
            tryPass: async () => ({ kind: "error", reason: "http", status }),
          },
        }),
      );
      expect(d.type).toBe("redirect");
      expect(events).toContainEqual({
        type: "try_pass_fail_closed",
        rid: "match-safety",
        reason: `http:${status}`,
        why: "http_response",
      });
      expect(events.map((e) => e.type)).not.toContain("try_pass_failed");
    }
  });
  it("Review H1: remembers the last answer per room; only a recent `queue` closes a timeout", async () => {
    const memory = createTryPassMemory();
    let answer: "queue" | "timeout" = "queue";
    const frontApi: ConnectorContext["frontApi"] = {
      consume: async () => "ok",
      cancel: async () => false,
      tryPass: async () =>
        answer === "queue"
          ? { kind: "queue", queueUrl: "x" }
          : { kind: "error", reason: "timeout" },
    };
    const at = (nowSec: number) => ctx({ frontApi, tryPassMemory: memory, nowSec });
    const u = "https://tazkarti.com/safety/x";
    expect((await decide(req(u), at(1000))).type).toBe("redirect");
    answer = "timeout";
    events.length = 0;
    expect((await decide(req(u), at(1060))).type).toBe("redirect");
    expect(events).toContainEqual({
      type: "try_pass_fail_closed",
      rid: "match-safety",
      reason: "timeout",
      why: "recent_queue",
    });
    expect((await decide(req(u), at(1061))).type).toBe("pass");
    // another room's memory does not leak
    memory.set("other-room", "queue", 1061);
    expect((await decide(req(u), at(1061))).type).toBe("pass");
  });
  it("shadow context never calls try-pass", async () => {
    let calls = 0;
    const frontApi = {
      consume: async () => "ok" as const,
      cancel: async () => true,
      tryPass: async () => {
        calls++;
        return { kind: "queue" as const, queueUrl: "x" };
      },
    };
    const d = await decide(req("https://tazkarti.com/safety/x"), ctx({ frontApi, shadow: true }));
    expect(d).toEqual({ type: "pass", setCookies: [], responseHeaders: {} });
    expect(calls).toBe(0);
  });
  it("identity-required safety-net rooms queue visitors that are not logged in", async () => {
    const s: IntegrationConfigSnapshot = {
      ...snapshot,
      rooms: {
        ...snapshot.rooms,
        "match-safety": {
          ...(snapshot.rooms["match-safety"] as ConnectorRoomConfig),
          identityRequired: true,
        },
      },
    };
    let calls = 0;
    const frontApi = {
      consume: async () => "ok" as const,
      cancel: async () => true,
      tryPass: async () => {
        calls++;
        return { kind: "error" as const, reason: "timeout" as const };
      },
    };
    const d = await decide(req("https://tazkarti.com/safety/x"), ctx({ snapshot: s, frontApi }));
    expect(d.type).toBe("redirect");
    expect(calls).toBe(0);
  });
  it("throws when the keyring has no active key (host fails closed)", async () => {
    await expect(
      decide(req("https://tazkarti.com/m1/x"), ctx({ integrationKeys: [] })),
    ).rejects.toThrow(/active/);
  });
  it("uses compiled rules when supplied", async () => {
    expect(
      await decide(req("https://tazkarti.com/m1/x"), ctx({ compiled: { rules: [], skipped: [] } })),
    ).toEqual({ type: "ignore" });
  });
});
