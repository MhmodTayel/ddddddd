import { describe, expect, it } from "vitest";
import {
  bucketHoldsAToken,
  buildPatch,
  defaultDynamicOutflow,
  defaultRoomDraft,
  defaultSafetyNet,
  diffRoom,
  issuesByPath,
  redisInstanceLocked,
  validateDynamicOutflow,
  validateRoomDraft,
  withMode,
} from "./roomForm.ts";

const valid = () => {
  const d = defaultRoomDraft("cairo-derby");
  d.displayName = { en: "Derby", ar: "الديربي" };
  d.schedule.startAt = "2027-01-09T19:00:00.000Z";
  return d;
};

describe("validateRoomDraft", () => {
  it("accepts a complete draft", () => {
    expect(validateRoomDraft(valid(), { isNew: true })).toEqual([]);
  });
  it("checks the id pattern only for new rooms", () => {
    const d = { ...valid(), id: "Bad Id" };
    expect(issuesByPath(validateRoomDraft(d, { isNew: true })).id).toBeTruthy();
    expect(validateRoomDraft(d)).toEqual([]);
  });
  it("requires both names and a start time for scheduled rooms", () => {
    const d = defaultRoomDraft("abc");
    const m = issuesByPath(validateRoomDraft(d));
    expect(m["displayName.en"]).toBeTruthy();
    expect(m["displayName.ar"]).toBeTruthy();
    expect(m["schedule.startAt"]).toBeTruthy();
    d.mode = "always";
    expect(issuesByPath(validateRoomDraft(d))["schedule.startAt"]).toBeUndefined();
  });
  it("orders the schedule", () => {
    const d = valid();
    d.schedule.prequeueStartAt = "2027-01-09T20:00:00.000Z";
    d.schedule.endAt = "2027-01-09T18:00:00.000Z";
    const m = issuesByPath(validateRoomDraft(d));
    expect(m["schedule.prequeueStartAt"]).toBeTruthy();
    expect(m["schedule.endAt"]).toBeTruthy();
  });
  it("enforces contract ranges", () => {
    const d = valid();
    d.tickMs = 100;
    d.outflowPerMin = 0;
    d.admissionTtlSec = 500;
    d.maxRedirects = 1.5;
    const m = issuesByPath(validateRoomDraft(d));
    expect(Object.keys(m)).toEqual(
      expect.arrayContaining(["tickMs", "outflowPerMin", "admissionTtlSec", "maxRedirects"]),
    );
  });
  it("needs a CAPTCHA site key unless CAPTCHA is off, and https URLs", () => {
    const d = valid();
    d.captcha = { mode: "always", siteKey: " " };
    d.targetAllowlist = ["http://x.test/", "https://ok.test/"];
    d.afterRedirectUrl = "ftp://x";
    const m = issuesByPath(validateRoomDraft(d));
    expect(m["captcha.siteKey"]).toBeTruthy();
    expect(m["targetAllowlist[0]"]).toBeTruthy();
    expect(m["targetAllowlist[1]"]).toBeUndefined();
    expect(m.afterRedirectUrl).toBeTruthy();
  });
  it("refuses CAPTCHA risk mode until a risk engine exists (review H4)", () => {
    const d = valid();
    d.captcha = { mode: "risk", siteKey: "0x4AAA" };
    expect(issuesByPath(validateRoomDraft(d))["captcha.mode"]).toBeTruthy();
    d.captcha = { mode: "always", siteKey: "0x4AAA" };
    expect(issuesByPath(validateRoomDraft(d))["captcha.mode"]).toBeUndefined();
  });
  it("rejects half-filled venue/message and a default layout outside the allowed list", () => {
    const d = valid();
    d.venue = { en: "Cairo", ar: "" };
    d.message = { en: "", ar: "" };
    d.layoutId = "a";
    d.allowedLayoutIds = ["b"];
    const m = issuesByPath(validateRoomDraft(d));
    expect(m.venue && m.message && m.layoutId).toBeTruthy();
  });
});

describe("patch and diff", () => {
  it("buildPatch sends only changed top-level fields", () => {
    const a = valid();
    const b = structuredClone(a);
    b.outflowPerMin = 9000;
    b.schedule.endAt = "2027-01-10T00:00:00.000Z";
    expect(Object.keys(buildPatch(a, b)).sort()).toEqual(["outflowPerMin", "schedule"]);
    expect(buildPatch(a, a)).toEqual({});
  });
  it("diffRoom lists field-level, labelled changes against the published draft", () => {
    const a = valid();
    const b = structuredClone(a);
    b.pow.diff = 20;
    b.outflowPerMin = 100;
    b.enabled = false;
    b.captcha.mode = "always";
    const d = diffRoom(a, b);
    expect(d.map((x) => x.field).sort()).toEqual([
      "captcha.mode",
      "enabled",
      "outflowPerMin",
      "pow.diff",
    ]);
    expect(d.find((x) => x.field === "pow.diff")).toMatchObject({
      label: "Proof-of-work difficulty",
      from: "16",
      to: "20",
    });
    expect(d.find((x) => x.field === "enabled")).toMatchObject({ from: "On", to: "Off" });
    expect(d.find((x) => x.field === "captcha.mode")?.to).toBe("Always");
    expect(diffRoom(null, b)).toEqual([]);
    expect(diffRoom(a, a)).toEqual([]);
  });
  it("diffRoom treats null and empty alike and shows times in the room timezone", () => {
    const a = valid();
    const b = structuredClone(a);
    b.venue = { en: "Cairo", ar: "القاهرة" };
    b.schedule.startAt = "2027-01-10T16:00:00.000Z";
    const d = diffRoom(a, b);
    expect(d.find((x) => x.field === "venue.en")).toMatchObject({ from: "—", to: "Cairo" });
    expect(d.find((x) => x.field === "schedule.startAt")?.to).toMatch(/10 Jan 2027/);
  });
});

describe("wave-4 rules", () => {
  it("requires the redeem bucket to hold at least one token (review #65)", () => {
    const d = valid();
    d.outflowPerMin = 5;
    d.bucketBurstSec = 10; // 50 < 60
    expect(issuesByPath(validateRoomDraft(d))["bucket.capacity"]).toBeTruthy();
    d.bucketBurstSec = 12; // 60
    expect(issuesByPath(validateRoomDraft(d))["bucket.capacity"]).toBeUndefined();
    expect(bucketHoldsAToken({ bucketBurstSec: 1, outflowPerMin: 60 })).toBe(true);
    expect(bucketHoldsAToken({ bucketBurstSec: 1, outflowPerMin: 59 })).toBe(false);
  });
  it("locks the Valkey instance while a published room is live", () => {
    expect(redisInstanceLocked("draft", "queue")).toBe(false);
    expect(redisInstanceLocked("published", null)).toBe(false);
    expect(redisInstanceLocked("published", "idle")).toBe(false);
    expect(redisInstanceLocked("published", "post")).toBe(false);
    for (const p of ["pre", "queue", "paused", "dormant"] as const) {
      expect(redisInstanceLocked("published", p)).toBe(true);
    }
  });
  it("defaults the room to the default instance", () => {
    expect(defaultRoomDraft("x").redisInstance).toBe("default");
  });
});

import { tabForIssue, tabForPath } from "./roomTabs.ts";

describe("tabForPath", () => {
  it("maps validation paths to tabs", () => {
    expect(tabForPath("schedule.startAt")).toBe("schedule");
    expect(tabForPath("targetAllowlist[1]")).toBe("advanced");
    expect(tabForPath("captcha.siteKey")).toBe("protection");
    expect(tabForPath("displayName.en")).toBe("general");
    expect(tabForPath("tickMs")).toBe("flow");
    expect(tabForPath("message")).toBe("display");
    expect(tabForPath("bucket.capacity")).toBe("flow");
    expect(tabForPath("redisInstance")).toBe("advanced");
  });
});

describe("safety net and attested PoW (wave 5)", () => {
  const sn = () => {
    const d = valid();
    return { ...d, ...withMode(d, "safety_net") };
  };

  it("defaults both new fields to null", () => {
    const d = defaultRoomDraft("x");
    expect(d.safetyNet).toBeNull();
    expect(d.attestedPowDiff).toBeNull();
  });
  it("switching mode keeps safetyNet in step with the API", () => {
    const d = sn();
    expect(d.safetyNet).toEqual(defaultSafetyNet());
    expect(validateRoomDraft(d, { isNew: true })).toEqual([]);
    expect(withMode(d, "always")).toEqual({ mode: "always", safetyNet: null });
    // keeps edited values when re-selecting safety_net
    const edited = { ...d, safetyNet: { ...defaultSafetyNet(), activatePerMin: 9000 } };
    expect(withMode(edited, "safety_net").safetyNet?.activatePerMin).toBe(9000);
  });
  it("requires safetyNet for safety_net rooms (422 `safetyNet` required)", () => {
    const d = { ...valid(), mode: "safety_net" as const };
    expect(issuesByPath(validateRoomDraft(d)).safetyNet).toBeTruthy();
  });
  it("requires deactivatePerMin < activatePerMin", () => {
    const d = sn();
    if (!d.safetyNet) throw new Error("safetyNet");
    d.safetyNet = { ...d.safetyNet, activatePerMin: 1000, deactivatePerMin: 1000 };
    expect(issuesByPath(validateRoomDraft(d))["safetyNet.deactivatePerMin"]).toBeTruthy();
    d.safetyNet = { ...d.safetyNet, deactivatePerMin: 999 };
    expect(validateRoomDraft(d)).toEqual([]);
    d.safetyNet = { ...d.safetyNet, deactivatePerMin: 0 };
    expect(validateRoomDraft(d)).toEqual([]);
  });
  it("range-checks the other safety-net fields like the API", () => {
    const bad = (patch: Partial<NonNullable<ReturnType<typeof sn>["safetyNet"]>>, path: string) => {
      const d = sn();
      d.safetyNet = { ...(d.safetyNet as NonNullable<typeof d.safetyNet>), ...patch };
      expect(issuesByPath(validateRoomDraft(d))[`safetyNet.${path}`], path).toBeTruthy();
    };
    bad({ activatePerMin: 0 }, "activatePerMin");
    bad({ deactivatePerMin: -1 }, "deactivatePerMin");
    bad({ deactivateAfterMin: 0 }, "deactivateAfterMin");
    bad({ deactivateAfterMin: 1441 }, "deactivateAfterMin");
    bad({ timeoutSessionMin: 31 }, "timeoutSessionMin");
    bad({ tryPassTimeoutMs: 299 }, "tryPassTimeoutMs");
    bad({ tryPassTimeoutMs: 801 }, "tryPassTimeoutMs");
    bad({ tryPassTimeoutMs: 500.5 }, "tryPassTimeoutMs");
    bad({ timeoutPolicy: "maybe" as "open" }, "timeoutPolicy");
  });
  it("validates attestedPowDiff: null, integer 0..24, not above pow.diff", () => {
    const d = valid();
    d.attestedPowDiff = 8;
    expect(validateRoomDraft(d)).toEqual([]);
    d.attestedPowDiff = 0;
    expect(validateRoomDraft(d)).toEqual([]);
    d.attestedPowDiff = d.pow.diff; // equal is allowed (the API rejects only >)
    expect(validateRoomDraft(d)).toEqual([]);
    d.attestedPowDiff = d.pow.diff + 1;
    expect(issuesByPath(validateRoomDraft(d)).attestedPowDiff).toBeTruthy();
    d.attestedPowDiff = 25;
    expect(issuesByPath(validateRoomDraft(d)).attestedPowDiff).toBeTruthy();
    d.attestedPowDiff = 2.5;
    expect(issuesByPath(validateRoomDraft(d)).attestedPowDiff).toBeTruthy();
  });
  it("patches and diffs the new fields", () => {
    const base = valid();
    const edited = { ...base, ...withMode(base, "safety_net"), attestedPowDiff: 6 };
    const patch = buildPatch(base, edited);
    expect(Object.keys(patch).sort()).toEqual(["attestedPowDiff", "mode", "safetyNet"]);
    const labels = diffRoom(base, edited).map((l) => l.field);
    expect(labels).toContain("attestedPowDiff");
    expect(labels).toContain("safetyNet.activatePerMin");
    expect(labels).toContain("safetyNet.timeoutPolicy");
  });
});

describe("wave 6 settings validation", () => {
  const dyn = () => ({ ...valid(), dynamicOutflow: defaultDynamicOutflow(3000) });
  const paths = (d: ReturnType<typeof valid>) => validateRoomDraft(d).map((i) => i.path);

  it("defaults for dynamic outflow satisfy every rule", () => {
    const d = dyn();
    expect(d.dynamicOutflow).toMatchObject({
      minPerMin: 600,
      maxPerMin: 6000,
      decreaseFactor: 0.7,
    });
    // Only the empty back-end name is missing.
    expect(paths(d)).toEqual(["dynamicOutflow.backend"]);
    d.dynamicOutflow = { ...d.dynamicOutflow, backend: "checkout-main" };
    expect(validateRoomDraft(d)).toEqual([]);
  });
  it("scales defaults to tiny and invalid outflows", () => {
    expect(defaultDynamicOutflow(3).minPerMin).toBe(1);
    expect(defaultDynamicOutflow(Number.NaN).maxPerMin).toBe(2000);
    expect(defaultDynamicOutflow(900_000).maxPerMin).toBe(1_000_000);
  });
  it("checks every dynamic outflow range from the contract", () => {
    const base = { ...defaultDynamicOutflow(3000), backend: "b" };
    const bad = (patch: object, path: string) =>
      expect(validateDynamicOutflow({ ...base, ...patch }, valid()).map((i) => i.path)).toContain(
        `dynamicOutflow.${path}`,
      );
    bad({ increasePct: 0 }, "increasePct");
    bad({ increasePct: 51 }, "increasePct");
    bad({ decreaseFactor: 0.29 }, "decreaseFactor");
    bad({ decreaseFactor: 0.96 }, "decreaseFactor");
    bad({ stepSec: 9 }, "stepSec");
    bad({ stepSec: 301 }, "stepSec");
    bad({ staleAfterSec: 29 }, "staleAfterSec");
    bad({ staleAfterSec: 601 }, "staleAfterSec");
    bad({ sloErrorRate: 1.1 }, "sloErrorRate");
    bad({ sloErrorRate: -0.1 }, "sloErrorRate");
    bad({ sloP95Ms: 0 }, "sloP95Ms");
    bad({ minPerMin: 0 }, "minPerMin");
    bad({ backend: "  " }, "backend");
    bad({ increasePct: Number.NaN }, "increasePct");
    for (const ok of [
      { increasePct: 1 },
      { increasePct: 50 },
      { decreaseFactor: 0.3 },
      { decreaseFactor: 0.95 },
      { sloErrorRate: 0 },
      { sloErrorRate: 1 },
      { stepSec: 10 },
      { staleAfterSec: 600 },
    ]) {
      expect(validateDynamicOutflow({ ...base, ...ok }, valid())).toEqual([]);
    }
  });
  it("requires min <= outflowPerMin <= max and min <= max", () => {
    const d = { ...valid(), outflowPerMin: 3000 };
    const at = (min: number, max: number) =>
      validateDynamicOutflow(
        { ...defaultDynamicOutflow(3000), backend: "b", minPerMin: min, maxPerMin: max },
        d,
      );
    expect(at(3000, 3000)).toEqual([]);
    expect(at(3001, 5000).map((i) => i.path)).toEqual(["dynamicOutflow.minPerMin"]);
    expect(at(1000, 2999).map((i) => i.path)).toEqual(["dynamicOutflow.maxPerMin"]);
    expect(at(5000, 1000).map((i) => i.code)).toContain("order");
  });
  it("applies the bucket rule at the minimum (burst × min >= 60)", () => {
    const d = { ...valid(), outflowPerMin: 3000, bucketBurstSec: 10 };
    const cfg = { ...defaultDynamicOutflow(3000), backend: "b" };
    expect(validateDynamicOutflow({ ...cfg, minPerMin: 6 }, d)).toEqual([]);
    const e = validateDynamicOutflow({ ...cfg, minPerMin: 5 }, d);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ path: "dynamicOutflow.minPerMin", code: "bucket.capacity" });
    // A longer burst window makes a smaller minimum fine.
    expect(validateDynamicOutflow({ ...cfg, minPerMin: 5 }, { ...d, bucketBurstSec: 12 })).toEqual(
      [],
    );
  });
  it("a concurrency cap needs session mode fixed (concurrencyCap.sliding)", () => {
    const d = { ...valid(), concurrencyCap: 5000 };
    expect(validateRoomDraft(d)).toEqual([]);
    const sliding = { ...d, session: { validityMin: 15, mode: "s" as const } };
    const i = validateRoomDraft(sliding);
    expect(i).toHaveLength(1);
    expect(i[0]).toMatchObject({ path: "concurrencyCap", code: "concurrencyCap.sliding" });
    expect(paths({ ...d, concurrencyCap: 0 })).toEqual(["concurrencyCap"]);
    expect(paths({ ...d, concurrencyCap: 1.5 })).toEqual(["concurrencyCap"]);
    expect(validateRoomDraft({ ...sliding, concurrencyCap: null })).toEqual([]);
  });
  it("notifications need an identity policy other than none", () => {
    const d = { ...valid(), notify: { enabled: true, leadSec: 120 } };
    expect(validateRoomDraft(d)[0]).toMatchObject({
      path: "notify.enabled",
      code: "notify.identity",
    });
    expect(validateRoomDraft({ ...d, identityPolicy: "optional" })).toEqual([]);
    expect(validateRoomDraft({ ...d, identityPolicy: "required" })).toEqual([]);
    expect(validateRoomDraft({ ...d, notify: { enabled: false, leadSec: 0 } })).toEqual([]);
  });
  it("lead time is 0..3600", () => {
    const d = { ...valid(), identityPolicy: "required" as const };
    expect(paths({ ...d, notify: { enabled: true, leadSec: 3601 } })).toEqual(["notify.leadSec"]);
    expect(paths({ ...d, notify: { enabled: true, leadSec: -1 } })).toEqual(["notify.leadSec"]);
    expect(paths({ ...d, notify: { enabled: true, leadSec: 3600 } })).toEqual([]);
    expect(paths({ ...d, notify: { enabled: true, leadSec: 0 } })).toEqual([]);
  });
  it("the Tazkarti event id is optional, up to 100 characters, no spaces", () => {
    expect(paths({ ...valid(), tazkartiEventId: "evt-1042" })).toEqual([]);
    expect(paths({ ...valid(), tazkartiEventId: "has space" })).toEqual(["tazkartiEventId"]);
    expect(paths({ ...valid(), tazkartiEventId: " " })).toEqual(["tazkartiEventId"]);
    expect(paths({ ...valid(), tazkartiEventId: "x".repeat(65) })).toEqual(["tazkartiEventId"]);
  });
  it("rejects an unknown access mode", () => {
    expect(paths({ ...valid(), access: "vip" as never })).toEqual(["access"]);
  });
});

describe("wave 6 in the publish diff and patch", () => {
  const base = () => {
    const d = defaultRoomDraft("r1");
    d.displayName = { en: "A", ar: "ب" };
    return d;
  };
  it("lists access, dynamic outflow, cap, notifications and event id changes", () => {
    const a = base();
    const b = {
      ...base(),
      access: "invite" as const,
      dynamicOutflow: { ...defaultDynamicOutflow(3000), backend: "checkout-main" },
      concurrencyCap: 8000,
      identityPolicy: "optional" as const,
      notify: { enabled: true, leadSec: 90 },
      tazkartiEventId: "evt-1",
    };
    const fields = diffRoom(a, b).map((l) => l.field);
    expect(fields).toEqual(
      expect.arrayContaining([
        "access",
        "dynamicOutflow.enabled",
        "dynamicOutflow.backend",
        "dynamicOutflow.minPerMin",
        "concurrencyCap",
        "notify.enabled",
        "notify.leadSec",
        "tazkartiEventId",
      ]),
    );
    const line = (f: string) => diffRoom(a, b).find((l) => l.field === f);
    expect(line("access")).toMatchObject({ from: "Public", to: "Invite only" });
    expect(line("dynamicOutflow.enabled")).toMatchObject({ from: "Off", to: "On" });
    expect(line("concurrencyCap")).toMatchObject({ from: "—", to: "8000" });
  });
  it("formats the SLO error rate as a percentage and ignores unchanged settings", () => {
    const a = { ...base(), dynamicOutflow: { ...defaultDynamicOutflow(3000), backend: "b" } };
    const b = { ...a, dynamicOutflow: { ...a.dynamicOutflow, sloErrorRate: 0.035 } };
    const d = diffRoom(a, b);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ field: "dynamicOutflow.sloErrorRate", from: "2%", to: "3.5%" });
    expect(diffRoom(a, a)).toEqual([]);
  });
  it("the patch carries the whole changed wave 6 object", () => {
    const a = base();
    const dyn = { ...defaultDynamicOutflow(3000), backend: "b" };
    expect(buildPatch(a, { ...a, dynamicOutflow: dyn, access: "invite" })).toEqual({
      dynamicOutflow: dyn,
      access: "invite",
    });
    expect(buildPatch(a, { ...a, notify: { enabled: false, leadSec: 5 } })).toEqual({
      notify: { enabled: false, leadSec: 5 },
    });
  });
});

describe("tabForIssue (review #130)", () => {
  it("routes path-less access.* issues to the invites tab and others by path", () => {
    expect(tabForIssue({ path: "", code: "access.noLists" })).toBe("invites");
    expect(tabForIssue({ path: "schedule.startAt", code: "range" })).toBe("schedule");
    expect(tabForIssue({ path: "", code: "config" })).toBe("advanced");
    expect(tabForIssue({ path: "concurrencyCap", code: "concurrencyCap.sliding" })).toBe("flow");
    expect(tabForIssue({ path: "notify.enabled", code: "notify.identity" })).toBe("protection");
  });
});
