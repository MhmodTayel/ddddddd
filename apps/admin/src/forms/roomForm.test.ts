import { describe, expect, it } from "vitest";
import {
  bucketHoldsAToken,
  buildPatch,
  defaultRoomDraft,
  diffRoom,
  issuesByPath,
  redisInstanceLocked,
  validateRoomDraft,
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

import { tabForPath } from "./roomTabs.ts";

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
