import { COHORT_SPACE, FIFO_BASE, type RoomStateDoc, type TicketClaims } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FLAGS,
  deriveViewModel,
  effectiveShow,
  etaMinutes,
  type LocalFlags,
  progressPct,
  splitDuration,
  updateFlags,
} from "./viewModel.ts";

const NOW = 1_800_000_000_000;
const ticket: Pick<TicketClaims, "rid" | "qid" | "ph" | "exp"> = {
  rid: "r1",
  qid: "q1",
  ph: "pre",
  exp: NOW / 1000 + 3600,
};

function state(over: Partial<RoomStateDoc> = {}): RoomStateDoc {
  return {
    v: 1,
    rid: "r1",
    phase: "queue",
    startsAt: new Date(NOW - 60_000).toISOString(),
    theta: 0,
    revealKey: "key",
    cohortN: 10_000,
    admittedCohort: 0,
    admittedSeq: 0,
    rateTargetPerMin: 600,
    rateObservedPerMin: 0,
    usersAheadCap: null,
    pollAfterSec: 5,
    message: null,
    layoutRef: null,
    issuedAt: NOW,
    ...over,
  };
}
const flags = (over: Partial<LocalFlags> = {}): LocalFlags => ({ ...DEFAULT_FLAGS, ...over });
/** A cohort key that has `ahead` people in front of it for cohortN = 10 000. */
const kAhead = (ahead: number) => Math.ceil((ahead / 10_000) * COHORT_SPACE) + 1;

describe("deriveViewModel", () => {
  it("shows the challenge state while there is no ticket", () => {
    const vm = deriveViewModel({ ticket: null, k: null, state: null, nowMs: NOW, flags: flags() });
    expect(vm).toMatchObject({ kind: "challenge", status: "checking" });
    const vm2 = deriveViewModel({
      ticket: null,
      k: null,
      state: state({ phase: "pre" }),
      nowMs: NOW,
      flags: flags({ joinStatus: "captcha" }),
    });
    expect(vm2).toMatchObject({ kind: "challenge", status: "captcha" });
  });

  it("no ticket and the room ended → ended", () => {
    const vm = deriveViewModel({
      ticket: null,
      k: null,
      state: state({ phase: "post" }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm.kind).toBe("ended");
  });

  it("no ticket and a fatal error → error_offline (fatal)", () => {
    const vm = deriveViewModel({
      ticket: null,
      k: null,
      state: null,
      nowMs: NOW,
      flags: flags({ fatalError: "BLOCKED_BY_RULE" }),
    });
    expect(vm).toMatchObject({ kind: "error_offline", reason: "fatal" });
  });

  it("prequeue: countdown to startsAt, never a position (D10)", () => {
    const vm = deriveViewModel({
      ticket,
      k: null,
      state: state({
        phase: "pre",
        startsAt: new Date(NOW + 90_000).toISOString(),
        revealKey: null,
      }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm).toMatchObject({ kind: "prequeue", msUntilStart: 90_000 });
  });

  it("prequeue countdown never goes negative", () => {
    const vm = deriveViewModel({
      ticket,
      k: null,
      state: state({ phase: "pre", startsAt: new Date(NOW - 5_000).toISOString() }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm).toMatchObject({ kind: "prequeue", msUntilStart: 0 });
  });

  it("prequeue without a start time is still prequeue", () => {
    const vm = deriveViewModel({
      ticket,
      k: null,
      state: state({ phase: "idle", startsAt: null }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm).toMatchObject({ kind: "prequeue", msUntilStart: null, startsAtMs: null });
  });

  it("drawing: queue phase but the sort key is not revealed yet", () => {
    const vm = deriveViewModel({
      ticket,
      k: null,
      state: state({ revealKey: null }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm.kind).toBe("drawing");
  });

  it("drawing (skeleton) while the first state fetch of a restored ticket is pending", () => {
    const vm = deriveViewModel({ ticket, k: null, state: null, nowMs: NOW, flags: flags() });
    expect(vm.kind).toBe("drawing");
  });

  it("waiting: uses computePosition for a cohort ticket", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(1284),
      state: state(),
      nowMs: NOW,
      flags: flags({ initialAhead: 2000 }),
    });
    expect(vm.kind).toBe("waiting");
    if (vm.kind !== "waiting") return;
    expect(vm.usersAhead).toBe(1284);
    expect(vm.ratePerMin).toBe(600);
    expect(vm.etaSec).toBe(Math.ceil((1284 / 600) * 60));
    expect(vm.progress).toBeCloseTo(35.8, 1);
  });

  it("waiting: prefers the observed rate", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(600),
      state: state({ rateObservedPerMin: 300 }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm).toMatchObject({ kind: "waiting", ratePerMin: 300 });
  });

  it("waiting: FIFO ticket and usersAheadCap", () => {
    const k = FIFO_BASE + 5000;
    const vm = deriveViewModel({
      ticket: { ...ticket, ph: "q" },
      k,
      state: state({ cohortN: 100, usersAheadCap: 500, startsAt: null }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm).toMatchObject({ kind: "waiting", usersAhead: 500 });
  });

  it("progress is 0 on the first waiting render", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(800),
      state: state(),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm).toMatchObject({ kind: "waiting", progress: 0 });
  });

  it("paused: keeps the place and the frozen progress", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(500),
      state: state({ phase: "paused", message: { en: "Back at 9", ar: "نعود ٩" } }),
      nowMs: NOW,
      flags: flags({ initialAhead: 1000 }),
    });
    expect(vm).toMatchObject({
      kind: "paused",
      usersAhead: 500,
      progress: 50,
      message: { en: "Back at 9" },
    });
  });

  it("your_turn: k <= theta, countdown from the first time eligible", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(10),
      state: state({ theta: kAhead(10) + 5 }),
      nowMs: NOW + 60_000,
      flags: flags({ eligibleAtMs: NOW, bookingWindowSec: 600 }),
    });
    expect(vm).toMatchObject({ kind: "your_turn", msLeft: 540_000, windowLeftPct: 90 });
  });

  it("your_turn wins over paused when already eligible", () => {
    const vm = deriveViewModel({
      ticket,
      k: 5,
      state: state({ phase: "paused", theta: 10 }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm.kind).toBe("your_turn");
  });

  it("expired: booking window ran out", () => {
    const vm = deriveViewModel({
      ticket,
      k: 5,
      state: state({ theta: 10 }),
      nowMs: NOW + 600_000,
      flags: flags({ eligibleAtMs: NOW, bookingWindowSec: 600 }),
    });
    expect(vm.kind).toBe("expired");
  });

  it("expired: server said ELIGIBILITY_EXPIRED", () => {
    const vm = deriveViewModel({
      ticket,
      k: 5,
      state: state({ theta: 10 }),
      nowMs: NOW,
      flags: flags({ eligibilityExpired: true }),
    });
    expect(vm.kind).toBe("expired");
  });

  it("expired: the ticket itself expired while still waiting", () => {
    const vm = deriveViewModel({
      ticket: { ...ticket, exp: NOW / 1000 - 1 },
      k: kAhead(100),
      state: state(),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm.kind).toBe("expired");
  });

  it("ended: phase post, dormant or the visitor left", () => {
    for (const phase of ["post", "dormant"] as const) {
      expect(
        deriveViewModel({ ticket, k: 5, state: state({ phase }), nowMs: NOW, flags: flags() }).kind,
      ).toBe("ended");
    }
    expect(
      deriveViewModel({
        ticket,
        k: 5,
        state: state(),
        nowMs: NOW,
        flags: flags({ cancelled: true }),
      }).kind,
    ).toBe("ended");
  });

  it("dormant keeps an already-eligible visitor in their turn (review H15)", () => {
    const vm = deriveViewModel({
      ticket,
      k: 5,
      state: state({ phase: "dormant", theta: 10 }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm.kind).toBe("your_turn");
  });

  it("error_offline: fail closed, keeps the last number", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(700),
      state: state(),
      nowMs: NOW,
      flags: flags({ offline: true, initialAhead: 900 }),
    });
    expect(vm).toMatchObject({ kind: "error_offline", reason: "offline", lastUsersAhead: 700 });
  });

  it("error_offline: a fatal error with a ticket", () => {
    const vm = deriveViewModel({
      ticket,
      k: null,
      state: state(),
      nowMs: NOW,
      flags: flags({ fatalError: "INTERNAL" }),
    });
    expect(vm).toMatchObject({ kind: "error_offline", reason: "fatal" });
  });

  it("passes the admin message through", () => {
    const vm = deriveViewModel({
      ticket,
      k: kAhead(5),
      state: state({ message: { en: "hi", ar: "مرحبا" } }),
      nowMs: NOW,
      flags: flags(),
    });
    expect(vm.message).toEqual({ en: "hi", ar: "مرحبا" });
  });
});

describe("helpers", () => {
  it("progressPct clamps and handles missing data", () => {
    expect(progressPct(null, 100)).toBe(0);
    expect(progressPct(50, null)).toBe(0);
    expect(progressPct(50, 0)).toBe(0);
    expect(progressPct(25, 100)).toBe(75);
    expect(progressPct(0, 100)).toBe(100);
    expect(progressPct(200, 100)).toBe(0);
  });

  it("splitDuration rounds up to whole seconds", () => {
    expect(splitDuration(0)).toEqual({ h: 0, m: 0, s: 0 });
    expect(splitDuration(1)).toEqual({ h: 0, m: 0, s: 1 });
    expect(splitDuration(3_661_000)).toEqual({ h: 1, m: 1, s: 1 });
    expect(splitDuration(-5)).toEqual({ h: 0, m: 0, s: 0 });
  });

  it("etaMinutes", () => {
    expect(etaMinutes(null)).toBeNull();
    expect(etaMinutes(0)).toBe(0);
    expect(etaMinutes(20)).toBe(1);
    expect(etaMinutes(400)).toBe(7);
  });

  it("updateFlags remembers the largest queue size and the first eligible time", () => {
    let f = flags();
    f = updateFlags(f, state(), kAhead(900), NOW);
    expect(f.initialAhead).toBe(900);
    f = updateFlags(f, state({ admittedCohort: 400 }), kAhead(900), NOW + 1);
    expect(f.initialAhead).toBe(900);
    expect(f.eligibleAtMs).toBeNull();
    f = updateFlags(f, state({ theta: COHORT_SPACE }), kAhead(900), NOW + 2);
    expect(f.eligibleAtMs).toBe(NOW + 2);
    f = updateFlags(f, state({ theta: COHORT_SPACE }), kAhead(900), NOW + 99);
    expect(f.eligibleAtMs).toBe(NOW + 2);
  });

  it("updateFlags ignores an unknown key", () => {
    const f = flags();
    expect(updateFlags(f, state(), null, NOW)).toBe(f);
  });
});

describe("booking deadline and showUsersAhead", () => {
  const elig = () => {
    const base = { ticket, k: kAhead(10), nowMs: NOW };
    return { ...base, state: state({ admittedCohort: 100, theta: COHORT_SPACE }) };
  };
  it("uses the server's eligibleUntil when known, else eligibleAt + window", () => {
    const e = elig();
    const local = deriveViewModel({ ...e, flags: flags({ eligibleAtMs: NOW - 1000 }) });
    expect(local.kind).toBe("your_turn");
    if (local.kind === "your_turn") expect(local.msLeft).toBe(599_000);
    const server = deriveViewModel({
      ...e,
      flags: flags({ eligibleAtMs: NOW - 1000, eligibleUntilMs: NOW + 42_000 }),
    });
    if (server.kind === "your_turn") expect(server.msLeft).toBe(42_000);
    else throw new Error(server.kind);
    const gone = deriveViewModel({
      ...e,
      flags: flags({ eligibleAtMs: NOW - 1000, eligibleUntilMs: NOW - 1 }),
    });
    expect(gone.kind).toBe("expired");
  });
  it("effectiveShow hides only the people-ahead number", () => {
    const show = { usersAhead: true, eta: true, progress: true, rate: false, lastUpdated: true };
    expect(effectiveShow(show, true)).toBe(show);
    expect(effectiveShow(show, false)).toEqual({ ...show, usersAhead: false });
  });
});
