import type { AccessRule } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  cidrContains,
  parseCidr,
  parseIp,
  type RequestFacts,
  RuleSet,
  requestFacts,
  ruleSetFor,
} from "../src/accessRules.ts";

const NOW = Date.parse("2030-06-01T12:00:00Z");
let seq = 0;
const rule = (
  action: AccessRule["action"],
  conditions: AccessRule["conditions"],
  over: Partial<AccessRule> = {},
): AccessRule => ({
  id: String(++seq),
  action,
  conditions,
  expiresAt: null,
  note: null,
  ...over,
});
const facts = (over: Partial<RequestFacts> = {}): RequestFacts => ({
  ip: "198.51.100.9",
  iph: "H".repeat(22),
  country: null,
  asn: null,
  ua: "Mozilla/5.0",
  ...over,
});
const verdict = (rules: AccessRule[], f: Partial<RequestFacts>) =>
  new RuleSet(rules).evaluate(facts(f), NOW);

describe("parseIp", () => {
  it("parses v4, v6, compressed, embedded-v4 and zone ids", () => {
    expect(parseIp("1.2.3.4")).toEqual({ v: 4, n: 0x01020304n });
    expect(parseIp("::1")).toEqual({ v: 6, n: 1n });
    expect(parseIp("2001:db8::ff")).toEqual({
      v: 6,
      n: 0x20010db8000000000000000000000000n + 0xffn,
    });
    expect(parseIp("fe80::1%eth0")).toEqual({ v: 6, n: 0xfe800000000000000000000000000001n });
    expect(parseIp("64:ff9b::1.2.3.4")?.n).toBe(0x0064ff9b000000000000000001020304n);
    expect(parseIp("2001:DB8:0:0:0:0:0:1")).toEqual(parseIp("2001:db8::1"));
  });
  it("maps IPv4-mapped IPv6 to IPv4 (both notations)", () => {
    expect(parseIp("::ffff:1.2.3.4")).toEqual({ v: 4, n: 0x01020304n });
    expect(parseIp("::ffff:102:304")).toEqual({ v: 4, n: 0x01020304n });
    expect(parseIp("0:0:0:0:0:ffff:1.2.3.4")).toEqual({ v: 4, n: 0x01020304n });
  });
  it("rejects garbage", () => {
    for (const bad of [
      "",
      "1.2.3",
      "1.2.3.256",
      "::g",
      "1:2:3:4:5:6:7:8:9",
      "example.com",
      "1.2.3.4.5",
      ":::",
    ])
      expect(parseIp(bad), bad).toBeNull();
  });
});

describe("parseCidr / cidrContains", () => {
  const has = (cidr: string, ip: string) => {
    const c = parseCidr(cidr);
    const a = parseIp(ip);
    return c !== null && a !== null && cidrContains(c, a);
  };
  it("matches v4 ranges on exact boundaries", () => {
    expect(has("10.0.0.0/8", "10.255.255.255")).toBe(true);
    expect(has("10.0.0.0/8", "11.0.0.0")).toBe(false);
    expect(has("192.0.2.128/25", "192.0.2.127")).toBe(false);
    expect(has("192.0.2.128/25", "192.0.2.128")).toBe(true);
    expect(has("0.0.0.0/0", "8.8.8.8")).toBe(true);
    expect(has("1.2.3.4", "1.2.3.4")).toBe(true);
    expect(has("1.2.3.4/32", "1.2.3.5")).toBe(false);
    expect(has("10.1.2.3/8", "10.9.9.9")).toBe(true); // host bits in the CIDR are masked
  });
  it("matches v6 ranges and never crosses families", () => {
    expect(has("2001:db8::/32", "2001:db8:ffff::1")).toBe(true);
    expect(has("2001:db8::/32", "2001:db9::")).toBe(false);
    expect(has("2001:db8::1/128", "2001:db8::1")).toBe(true);
    expect(has("::/0", "2001:db8::1")).toBe(true);
    expect(has("::/0", "1.2.3.4")).toBe(false);
    expect(has("0.0.0.0/0", "2001:db8::1")).toBe(false);
  });
  it("treats IPv4-mapped addresses as IPv4, in CIDRs and in clients", () => {
    expect(has("1.2.3.0/24", "::ffff:1.2.3.77")).toBe(true);
    expect(has("::ffff:1.2.3.0/120", "1.2.3.77")).toBe(true);
    expect(has("::ffff:1.2.3.0/120", "1.2.4.1")).toBe(false);
    expect(has("::ffff:1.2.3.4", "1.2.3.4")).toBe(true);
    expect(parseCidr("::ffff:0:0/80")).toBeNull(); // cannot be expressed on IPv4
  });
  it("rejects malformed CIDRs", () => {
    for (const bad of [
      "10.0.0.0/33",
      "2001:db8::/129",
      "1.2.3.4/",
      "1.2.3.4/x",
      "nope/8",
      "1.2.3.4/8/8",
      "fe80::1%x/64",
    ])
      expect(parseCidr(bad), bad).toBeNull();
  });
});

describe("RuleSet.evaluate", () => {
  it("no rules / no match → null", () => {
    expect(verdict([], {})).toBeNull();
    expect(verdict([rule("block", { cidrs: ["10.0.0.0/8"] })], {})).toBeNull();
  });
  it("first match wins in the given order", () => {
    const allow = rule("allow", { cidrs: ["198.51.100.0/24"] });
    const block = rule("block", { cidrs: ["198.51.100.0/24"] });
    expect(verdict([allow, block], {})).toEqual({ action: "allow", ruleId: allow.id });
    expect(verdict([block, allow], {})).toEqual({ action: "block", ruleId: block.id });
  });
  it("conditions are ANDed, list entries ORed", () => {
    const r = rule("block", { cidrs: ["198.51.100.0/24", "10.0.0.0/8"], countries: ["RU", "CN"] });
    expect(verdict([r], { country: "CN" })).toMatchObject({ action: "block" });
    expect(verdict([r], { country: "US" })).toBeNull();
    expect(verdict([r], { country: null })).toBeNull();
    expect(verdict([r], { ip: "10.1.1.1", country: "RU" })).toMatchObject({ action: "block" });
    expect(verdict([r], { ip: "11.1.1.1", country: "RU" })).toBeNull();
  });
  it("matches iph, asn, country (case-normalised) and user-agent substrings (case-insensitive)", () => {
    const iph = "Q".repeat(22);
    expect(verdict([rule("block", { iphs: [iph] })], { iph })).not.toBeNull();
    expect(verdict([rule("block", { iphs: [iph] })], {})).toBeNull();
    expect(verdict([rule("challenge", { asns: [64500, 64501] })], { asn: 64501 })).not.toBeNull();
    expect(verdict([rule("challenge", { asns: [64500] })], { asn: null })).toBeNull();
    expect(verdict([rule("block", { countries: ["ru"] })], { country: "RU" })).not.toBeNull();
    const ua = rule("block", { uaContains: ["HeadlessChrome", "python-requests"] });
    expect(verdict([ua], { ua: "Mozilla/5.0 headlesschrome/120" })).not.toBeNull();
    expect(verdict([ua], { ua: "Python-Requests/2.31" })).not.toBeNull();
    expect(verdict([ua], { ua: "Mozilla/5.0 Safari" })).toBeNull();
    expect(verdict([ua], { ua: "" })).toBeNull();
  });
  it("IPv6 and mapped-IPv4 clients against v4 and v6 rules", () => {
    const v6 = rule("block", { cidrs: ["2001:db8::/32"] });
    const v4 = rule("allow", { cidrs: ["203.0.113.0/24"] });
    expect(verdict([v6, v4], { ip: "2001:db8::dead:beef" })).toMatchObject({ action: "block" });
    expect(verdict([v6, v4], { ip: "::ffff:203.0.113.5" })).toMatchObject({ action: "allow" });
    expect(verdict([v6, v4], { ip: "2001:4860::1" })).toBeNull();
  });
  it("expired rules are ignored at runtime (even if still present in the snapshot)", () => {
    const expired = rule("block", { countries: ["RU"] }, { expiresAt: "2030-06-01T11:59:59Z" });
    const at = rule("block", { countries: ["RU"] }, { expiresAt: "2030-06-01T12:00:00Z" });
    const live = rule("challenge", { countries: ["RU"] }, { expiresAt: "2030-06-01T12:00:01Z" });
    expect(verdict([expired], { country: "RU" })).toBeNull();
    expect(verdict([at], { country: "RU" })).toBeNull(); // expires AT now = expired
    expect(verdict([expired, at, live], { country: "RU" })).toMatchObject({
      action: "challenge",
      ruleId: live.id,
    });
  });
  it("malformed rules never match (no accidental match-everything)", () => {
    for (const r of [
      rule("block", {}),
      rule("block", { cidrs: [] }),
      rule("block", { cidrs: ["garbage", "10.0.0.0/99"] }),
      rule("block", { uaContains: [""] }),
      rule("block", { countries: ["RU"] }, { expiresAt: "not-a-date" }),
    ])
      expect(verdict([r], { country: "RU", ua: "x" }), JSON.stringify(r)).toBeNull();
    // a valid entry next to a broken one still works
    expect(verdict([rule("block", { cidrs: ["garbage", "198.51.100.0/24"] })], {})).not.toBeNull();
    // an unparseable client address matches nothing by CIDR
    expect(verdict([rule("block", { cidrs: ["0.0.0.0/0"] })], { ip: "not-an-ip" })).toBeNull();
  });
  it("ruleSetFor compiles once per snapshot array and tolerates missing rules", () => {
    const rules = [rule("block", { countries: ["RU"] })];
    expect(ruleSetFor(rules)).toBe(ruleSetFor(rules));
    expect(ruleSetFor(undefined).evaluate(facts(), NOW)).toBeNull();
    expect(ruleSetFor([]).size).toBe(0);
  });
});

describe("requestFacts", () => {
  const cfg = { trustProxy: true, asnHeader: "cf-ipasn" };
  it("reads country, ASN and user agent behind a trusted proxy", () => {
    const f = requestFacts(
      { "cf-ipcountry": "eg", "cf-ipasn": "AS64500", "user-agent": "UA/1" },
      "1.2.3.4",
      "h",
      cfg,
    );
    expect(f).toMatchObject({ country: "EG", asn: 64500, ua: "UA/1", ip: "1.2.3.4", iph: "h" });
    expect(requestFacts({ "cf-ipasn": "64501" }, "1.2.3.4", "h", cfg).asn).toBe(64501);
  });
  it("ignores edge headers when the proxy is not trusted or the header is unset/garbage", () => {
    const h = { "cf-ipcountry": "EG", "cf-ipasn": "64500" };
    expect(
      requestFacts(h, "1.2.3.4", "h", { trustProxy: false, asnHeader: "cf-ipasn" }),
    ).toMatchObject({
      country: null,
      asn: null,
    });
    expect(requestFacts(h, "1.2.3.4", "h", { trustProxy: true, asnHeader: null }).asn).toBeNull();
    expect(
      requestFacts({ "cf-ipcountry": "XYZ", "cf-ipasn": "x1" }, "1.2.3.4", "h", cfg),
    ).toMatchObject({ country: null, asn: null });
  });
  it("truncates the user agent to 256 chars", () => {
    expect(requestFacts({ "user-agent": "a".repeat(1000) }, "1.2.3.4", "h", cfg).ua).toHaveLength(
      256,
    );
  });
});
