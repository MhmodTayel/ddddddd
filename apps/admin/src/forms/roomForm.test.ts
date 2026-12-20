import { describe, expect, it } from "vitest";
import {
  buildPatch,
  defaultRoomDraft,
  diffSummary,
  issuesByPath,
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
  it("diffSummary flattens nested changes", () => {
    const a = valid();
    const b = structuredClone(a);
    b.pow.diff = 20;
    b.outflowPerMin = 100;
    const d = diffSummary(a, b);
    expect(d.map((x) => x.field).sort()).toEqual(["outflowPerMin", "pow.diff"]);
    expect(d.find((x) => x.field === "pow.diff")).toMatchObject({ from: "16", to: "20" });
    expect(diffSummary(null, b)[0]?.field).toBe("(first publish)");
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
  });
});
