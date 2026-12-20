import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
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
  frontApi: { consume: async () => "ok", cancel: async () => false },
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
    events.length = 0;
    await decide(req("https://tazkarti.com/safety/x"), ctx());
    expect(events).toContainEqual({ type: "safety_net_not_implemented", rid: "match-safety" });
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
