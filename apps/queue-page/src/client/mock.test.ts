import { computePosition } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { DEFAULT_MOCK, MockQueueClient } from "./mock.ts";

describe("MockQueueClient", () => {
  it("runs pre-queue → draw → waiting → your turn on a virtual clock", async () => {
    let now = 1_800_000_000_000;
    const c = new MockQueueClient({ ...DEFAULT_MOCK, startOffsetSec: -30 }, () => now);
    const ticket = await c.enqueue("mock-room", {} as never);
    const t = { jws: ticket.ticket, claims: ticket.claims };

    let s = await c.getState();
    expect(s.phase).toBe("pre");
    expect(await c.resolveSortKey(t, s)).toBeNull();

    now += 31_000; // vt = 1: drawing
    s = await c.getState();
    expect(s.phase).toBe("queue");
    expect(s.revealKey).toBeNull();

    now += 4_000; // vt = 5
    s = await c.getState();
    const k = await c.resolveSortKey(t, s);
    expect(k).not.toBeNull();
    const p1 = computePosition(k, s);
    expect(p1.eligible).toBe(false);
    expect(p1.usersAhead).toBeLessThanOrEqual(1284);
    expect(p1.usersAhead).toBeGreaterThan(1200);

    now += 60_000;
    const p2 = computePosition(k, await c.getState());
    expect(p2.usersAhead).toBeLessThan(p1.usersAhead ?? 0);

    now += 200_000;
    const p3 = computePosition(k, await c.getState());
    expect(p3.eligible).toBe(true);
  });

  it("paused scenario freezes the admission counter", async () => {
    let now = 1_800_000_000_000;
    const c = new MockQueueClient(
      { ...DEFAULT_MOCK, startOffsetSec: 0, scenario: "paused", eventAtSec: 10 },
      () => now,
    );
    now += 20_000;
    const a = await c.getState();
    now += 20_000;
    const b = await c.getState();
    expect(a.phase).toBe("paused");
    expect(b.admittedCohort).toBe(a.admittedCohort);
  });

  it("speed accelerates the clock", async () => {
    let now = 1_800_000_000_000;
    const c = new MockQueueClient({ ...DEFAULT_MOCK, startOffsetSec: -30, speed: 10 }, () => now);
    now += 4_000; // vt = +10
    expect((await c.getState()).phase).toBe("queue");
  });

  it("captcha scenario demands a token", async () => {
    const c = new MockQueueClient({ ...DEFAULT_MOCK, scenario: "captcha" });
    await expect(c.enqueue("r", {} as never)).rejects.toMatchObject({ code: "CAPTCHA_REQUIRED" });
    await expect(c.enqueue("r", { captchaToken: "x" } as never)).resolves.toBeTruthy();
  });
});
