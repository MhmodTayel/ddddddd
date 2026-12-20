import { randomBytes } from "node:crypto";
import { deterministicQid, hashIdentity } from "@flowgate/protocol/node";
import { describe, expect, it } from "vitest";
import { loadConfig, Metrics, parseEvent, resolveQid } from "../src/index.ts";

const env = (o: Record<string, string> = {}) => ({
  FLOWGATE_ROOM_SECRET: randomBytes(32).toString("base64url"),
  FLOWGATE_HASH_PEPPER: randomBytes(32).toString("base64url"),
  ...o,
});
const body = (o: unknown) => Buffer.from(JSON.stringify(o));
const env0 = { id: "e1", at: "2026-12-20T10:00:00Z" };

describe("parseEvent", () => {
  it("accepts a valid order.completed (qid or userId, room or event)", () => {
    const r = parseEvent(
      "tazkarti.order.completed",
      body({
        ...env0,
        type: "tazkarti.order.completed",
        data: { eventId: "evt-1", userId: "u1", orderId: "o1" },
      }),
    );
    expect(r).toMatchObject({ ok: true, event: { id: "e1", data: { eventId: "evt-1" } } });
  });

  it.each([
    ["not json", Buffer.from("{nope")],
    ["array", body([])],
    ["missing id", body({ type: "tazkarti.order.completed", at: env0.at, data: {} })],
    ["type mismatch", body({ ...env0, type: "tazkarti.event.soldout", data: { eventId: "x" } })],
    [
      "bad at",
      body({
        id: "e",
        at: "yesterday",
        type: "tazkarti.order.completed",
        data: { roomId: "room-a", userId: "u", orderId: "o" },
      }),
    ],
    [
      "no room reference",
      body({ ...env0, type: "tazkarti.order.completed", data: { userId: "u", orderId: "o" } }),
    ],
    [
      "no identity",
      body({ ...env0, type: "tazkarti.order.completed", data: { roomId: "room-a", orderId: "o" } }),
    ],
    [
      "no orderId",
      body({ ...env0, type: "tazkarti.order.completed", data: { roomId: "room-a", userId: "u" } }),
    ],
    [
      "bad qid",
      body({
        ...env0,
        type: "tazkarti.order.completed",
        data: { roomId: "room-a", flowgateQid: "a b", orderId: "o" },
      }),
    ],
  ])("rejects order.completed: %s", (_n, b) => {
    expect(parseEvent("tazkarti.order.completed", b).ok).toBe(false);
  });

  it("validates checkout.health ranges", () => {
    const ok = { backend: "checkout", p95Ms: 420, errorRate: 0.01, windowSec: 15 };
    const mk = (d: object) =>
      parseEvent(
        "tazkarti.checkout.health",
        body({ ...env0, type: "tazkarti.checkout.health", data: d }),
      );
    expect(mk(ok).ok).toBe(true);
    expect(mk({ ...ok, errorRate: 1.5 }).ok).toBe(false);
    expect(mk({ ...ok, p95Ms: -1 }).ok).toBe(false);
    expect(mk({ ...ok, windowSec: 0 }).ok).toBe(false);
    expect(mk({ ...ok, backend: "" }).ok).toBe(false);
    expect(mk({ ...ok, p95Ms: "12" }).ok).toBe(false);
  });

  it("validates event.soldout and unknown routing keys", () => {
    const mk = (d: object) =>
      parseEvent(
        "tazkarti.event.soldout",
        body({ ...env0, type: "tazkarti.event.soldout", data: d }),
      );
    expect(mk({ eventId: "evt" }).ok).toBe(true);
    expect(mk({}).ok).toBe(false);
    expect(
      parseEvent("tazkarti.other", body({ ...env0, type: "tazkarti.other", data: {} })).ok,
    ).toBe(false);
  });
});

describe("resolveQid", () => {
  const s = { roomSecret: randomBytes(32), hashPepper: randomBytes(32) };
  it("prefers the qid carried by the event", () => {
    expect(resolveQid(s, "room-a", { flowgateQid: "Q".repeat(22), userId: "u" })).toBe(
      "Q".repeat(22),
    );
  });
  it("derives it exactly like the Front API (hashIdentity → deterministicQid)", () => {
    const idh = hashIdentity(s.hashPepper, "user-42");
    expect(resolveQid(s, "room-a", { userId: "user-42" })).toBe(
      deterministicQid(s.roomSecret, "room-a", idh),
    );
    expect(resolveQid(s, "room-a", { userId: "user-42" })).not.toBe(
      resolveQid(s, "room-b", { userId: "user-42" }),
    );
  });
  it("returns null without any identity", () => {
    expect(resolveQid(s, "room-a", {})).toBeNull();
  });
});

describe("loadConfig / Metrics", () => {
  it("applies defaults and fails fast on bad secrets", () => {
    const c = loadConfig(env());
    expect(c).toMatchObject({ port: 9102, prefetch: 50, queue: "flowgate.event-bridge" });
    expect(() => loadConfig({})).toThrow(/FLOWGATE_ROOM_SECRET[\s\S]*FLOWGATE_HASH_PEPPER/);
    expect(() => loadConfig(env({ FLOWGATE_ROOM_SECRET: "abc" }))).toThrow(/32 bytes/);
  });
  it("renders the metrics contract", () => {
    const m = new Metrics();
    m.countConsumed("tazkarti.event.soldout", "ok");
    m.countConsumed("tazkarti.event.soldout", "ok");
    m.outboxPublished = 3;
    const t = m.render();
    expect(t).toContain(
      'flowgate_events_consumed_total{type="tazkarti.event.soldout",result="ok"} 2',
    );
    expect(t).toContain("flowgate_outbox_published_total 3");
    expect(t).toContain("flowgate_outbox_lag_seconds 0");
  });
});
