import type { ConnectorRoomConfig, IntegrationConfigSnapshot } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  type ConnectorContext,
  type ConnectorEvent,
  type ConnectorRequest,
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
  it("401/403 from try-pass is a loud config error and follows the timeout policy", async () => {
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
    expect(d.type).toBe("pass");
    expect(events).toContainEqual({
      type: "front_api_config_error",
      op: "try-pass",
      status: 403,
      rid: "match-safety",
    });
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
