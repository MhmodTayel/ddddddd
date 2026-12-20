import type { AccessRuleRecord } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  blankRuleForm,
  changedRuleFields,
  conditionEntries,
  hasChallengeRule,
  isIPv4,
  isIPv6,
  isValidCidr,
  needsCaptchaKey,
  normalizeCidr,
  parseRuleForm,
  ruleErrors,
  ruleToForm,
  sameRuleContent,
  splitList,
} from "./accessRules.ts";

const NOW = Date.parse("2027-01-01T00:00:00Z");
const IPH = "aB3dE6gH9jK2mN5pQ8sT1v";

describe("CIDR validation", () => {
  it("accepts IPv4 addresses and ranges", () => {
    for (const ok of ["1.2.3.4", "203.0.113.0/24", "0.0.0.0/0", "255.255.255.255/32"])
      expect(isValidCidr(ok), ok).toBe(true);
  });
  it("rejects bad IPv4", () => {
    for (const bad of [
      "1.2.3",
      "1.2.3.256",
      "01.2.3.4",
      "1.2.3.4/33",
      "1.2.3.4/",
      "1.2.3.4/-1",
      "a.b.c.d",
      "",
    ])
      expect(isValidCidr(bad), bad).toBe(false);
  });
  it("accepts IPv6 forms", () => {
    for (const ok of [
      "::",
      "::1",
      "2001:db8::/32",
      "2001:DB8:cafe::/48",
      "fe80::1",
      "1:2:3:4:5:6:7:8",
      "1:2:3:4:5:6:7::",
      "::ffff:1.2.3.4",
      "2001:db8::1/128",
    ])
      expect(isValidCidr(ok), ok).toBe(true);
  });
  it("rejects bad IPv6", () => {
    for (const bad of [
      "2001:db8:::1",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7",
      "12345::1",
      "g::1",
      "::1/129",
      "fe80::1%eth0",
      "1::2::3",
      "1.2.3.4::",
    ])
      expect(isValidCidr(bad), bad).toBe(false);
  });
  it("normalises to lowercase addr/prefix", () => {
    expect(normalizeCidr(" 1.2.3.4 ")).toBe("1.2.3.4/32");
    expect(normalizeCidr("2001:DB8::/32")).toBe("2001:db8::/32");
    expect(isIPv4("1.2.3.4") && !isIPv6("1.2.3.4")).toBe(true);
  });
});

describe("parseRuleForm", () => {
  const form = (patch: Partial<ReturnType<typeof blankRuleForm>>) => ({
    ...blankRuleForm(null),
    ...patch,
  });

  it("builds a normalised input from text lists", () => {
    const { input, issues } = parseRuleForm(
      form({
        action: "challenge",
        roomId: "egypt-morocco",
        cidrs: "203.0.113.0/24\n2001:DB8::/32, 203.0.113.0/24",
        countries: "ru cn",
        asns: "64496",
        uaContains: "python-requests\n curl/ ",
        iphs: IPH,
        expiresAt: "2027-01-02T00:00:00Z",
        note: "  scrapers ",
      }),
      NOW,
    );
    expect(issues).toEqual([]);
    expect(input).toEqual({
      roomId: "egypt-morocco",
      priority: 100,
      action: "challenge",
      conditions: {
        cidrs: ["203.0.113.0/24", "2001:db8::/32"],
        iphs: [IPH],
        countries: ["RU", "CN"],
        asns: [64496],
        uaContains: ["python-requests", "curl/"],
      },
      expiresAt: "2027-01-02T00:00:00.000Z",
      note: "scrapers",
    });
  });

  it("requires a condition", () => {
    const { issues } = parseRuleForm(form({}), NOW);
    expect(ruleErrors(issues).conditions).toBeTruthy();
  });

  it("flags each invalid entry with its list index and rolls it up per list", () => {
    const { issues } = parseRuleForm(
      form({
        cidrs: "1.2.3.4\n999.1.1.1\n10.0.0.0/40",
        countries: "EGY",
        asns: "0",
        iphs: "short",
      }),
      NOW,
    );
    expect(issues.map((i) => i.path)).toEqual([
      "conditions.cidrs[1]",
      "conditions.cidrs[2]",
      "conditions.iphs[0]",
      "conditions.countries[0]",
      "conditions.asns[0]",
    ]);
    const m = ruleErrors(issues);
    expect(m["conditions.cidrs"]).toContain("999.1.1.1");
    expect(m.conditions).toBeUndefined();
  });

  it("checks priority, expiry (future) and note length", () => {
    const base = { cidrs: "1.2.3.4" };
    expect(
      ruleErrors(parseRuleForm(form({ ...base, priority: -1 }), NOW).issues).priority,
    ).toBeTruthy();
    expect(
      ruleErrors(parseRuleForm(form({ ...base, priority: 1.5 }), NOW).issues).priority,
    ).toBeTruthy();
    expect(
      ruleErrors(parseRuleForm(form({ ...base, priority: null }), NOW).issues).priority,
    ).toBeTruthy();
    expect(
      ruleErrors(parseRuleForm(form({ ...base, expiresAt: "2026-12-31T00:00:00Z" }), NOW).issues)
        .expiresAt,
    ).toBeTruthy();
    expect(
      ruleErrors(parseRuleForm(form({ ...base, expiresAt: "nonsense" }), NOW).issues).expiresAt,
    ).toBeTruthy();
    expect(
      ruleErrors(parseRuleForm(form({ ...base, note: "x".repeat(501) }), NOW).issues).note,
    ).toBeTruthy();
  });

  it("limits lists to 100 entries and user agents to 64 chars", () => {
    const many = Array.from(
      { length: 101 },
      (_, i) => `10.0.${Math.floor(i / 256)}.${i % 256}`,
    ).join("\n");
    expect(
      ruleErrors(parseRuleForm(form({ cidrs: many }), NOW).issues)["conditions.cidrs"],
    ).toBeTruthy();
    expect(
      ruleErrors(parseRuleForm(form({ uaContains: "x".repeat(65) }), NOW).issues)[
        "conditions.uaContains"
      ],
    ).toBeTruthy();
  });

  it("round-trips a record through the form", () => {
    const rec = parseRuleForm(form({ cidrs: "1.2.3.0/24", countries: "EG" }), NOW).input;
    const again = parseRuleForm(ruleToForm(rec), NOW).input;
    expect(again).toEqual(rec);
  });

  it("splits lists on newlines, commas and spaces (user agents: lines only)", () => {
    expect(splitList("a, b\nc  d")).toEqual(["a", "b", "c", "d"]);
    expect(splitList("Mozilla/5.0 (X11)\ncurl/", true)).toEqual(["Mozilla/5.0 (X11)", "curl/"]);
  });
});

const rec = (over: Partial<AccessRuleRecord> = {}): AccessRuleRecord => ({
  id: "1",
  revision: 1,
  roomId: null,
  priority: 10,
  action: "block",
  conditions: { cidrs: ["1.2.3.4/32"] },
  expiresAt: null,
  note: null,
  createdAt: "2027-01-01T00:00:00Z",
  createdBy: "x",
  recentHits: 3,
  ...over,
});

describe("rule helpers", () => {
  it("lists only non-empty conditions in a fixed order", () => {
    expect(
      conditionEntries({ uaContains: ["curl/"], asns: [1, 2], cidrs: [], countries: ["EG"] }),
    ).toEqual([
      { key: "countries", values: ["EG"] },
      { key: "asns", values: ["1", "2"] },
      { key: "uaContains", values: ["curl/"] },
    ]);
  });
  it("detects concurrent edits ignoring hit counters", () => {
    expect(sameRuleContent(rec(), rec({ recentHits: 99 }))).toBe(true);
    expect(sameRuleContent(rec(), rec({ note: "changed" }))).toBe(false);
    expect(sameRuleContent(rec(), rec({ conditions: { cidrs: ["5.5.5.5/32"] } }))).toBe(false);
  });
  it("lists the fields that differ between two versions of a rule", () => {
    expect(changedRuleFields(rec(), rec({ revision: 2, recentHits: 5 }))).toEqual([]);
    expect(changedRuleFields(rec(), rec({ note: "x", priority: 3 }))).toEqual(["priority", "note"]);
    expect(changedRuleFields(rec(), rec({ conditions: { asns: [1] } }))).toEqual(["conditions"]);
  });
  it("warns about challenge rules on a room without a CAPTCHA site key (#85)", () => {
    const rules = [rec({ action: "challenge", roomId: "r1" })];
    expect(needsCaptchaKey(rules, "r1", null, NOW)).toBe(true);
    expect(needsCaptchaKey(rules, "r1", "  ", NOW)).toBe(true);
    expect(needsCaptchaKey(rules, "r1", "0x4AAA", NOW)).toBe(false);
    expect(needsCaptchaKey(rules, "r2", null, NOW)).toBe(false);
    // tenant-wide challenge rules apply to every room
    expect(needsCaptchaKey([rec({ action: "challenge" })], "r2", null, NOW)).toBe(true);
    // block/allow rules never need a CAPTCHA
    expect(needsCaptchaKey([rec({ action: "allow" })], "r1", null, NOW)).toBe(false);
    // expired challenge rules do not count
    const expired = rec({ action: "challenge", expiresAt: "2026-01-01T00:00:00Z" });
    expect(hasChallengeRule([expired], "r1", NOW)).toBe(false);
  });
});
