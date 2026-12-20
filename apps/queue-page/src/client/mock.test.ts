import { computePosition } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { DEFAULT_MOCK, MockQueueClient, mockConfigFromParams } from "./mock.ts";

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

describe("MockQueueClient wave 2", () => {
  it("serves the contract RoomInfo, incl. showUsersAhead and captcha", async () => {
    const q = (s: string) => new MockQueueClient(mockConfigFromParams(new URLSearchParams(s)));
    expect((await q("").getRoomInfo()).showUsersAhead).toBe(true);
    expect((await q("hideahead=1").getRoomInfo()).showUsersAhead).toBe(false);
    expect((await q("scenario=captcha").getRoomInfo()).captcha?.provider).toBe("turnstile");
  });

  it("reports existing places and the server booking deadline (with clock skew)", async () => {
    let now = 1_800_000_000_000;
    const cfg = mockConfigFromParams(
      new URLSearchParams("existing=1&skew=5&t=0&ahead=60&rate=600"),
    );
    const c = new MockQueueClient(cfg, () => now);
    const e = await c.enqueue("mock-room", {} as never);
    expect(e.existing).toBe(true);
    const t = { jws: e.ticket, claims: e.claims };
    expect((await c.getTicketStatus("mock-room", t)).eligibleUntil).toBeNull();
    now += 20_000; // eligible at vt = drawSec + 6 s
    const st = await c.getTicketStatus("mock-room", t);
    expect(st.eligible).toBe(true);
    // server clock is 5 s ahead of `now`; eligible since vt=8 → 12 s ago on the server clock.
    expect(st.eligibleUntil).toBe(now + 5_000 - 12_000 + cfg.bookingWindowSec * 1000);
  });
});

describe("MockQueueClient invite and notify (wave 6)", () => {
  const base = { challenge: "c", solution: "s", target: "x", idempotencyKey: "k" };
  const invite = (p = "invite=1&notify=1") =>
    new MockQueueClient(mockConfigFromParams(new URLSearchParams(p)));

  it("reports access and notifyAvailable in RoomInfo", async () => {
    expect(await invite().getRoomInfo()).toMatchObject({ access: "invite", notifyAvailable: true });
    expect(await invite("").getRoomInfo()).toMatchObject({
      access: "public",
      notifyAvailable: false,
    });
  });

  it("an invite-only room refuses no invite and a wrong code, accepts the code or a token", async () => {
    const c = invite();
    await expect(c.enqueue("r", base)).rejects.toMatchObject({ code: "INVITE_REQUIRED" });
    await expect(c.enqueue("r", { ...base, invite: { code: "nope" } })).rejects.toMatchObject({
      code: "INVITE_INVALID",
    });
    await expect(c.enqueue("r", { ...base, invite: { code: "mock-1234" } })).resolves.toBeTruthy();
    await expect(c.enqueue("r", { ...base, invite: { token: "a.b.c" } })).resolves.toBeTruthy();
  });

  it("a public room ignores invites", async () => {
    await expect(invite("").enqueue("r", base)).resolves.toBeTruthy();
  });
});
