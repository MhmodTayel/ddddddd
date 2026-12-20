import type { AbuseReason, AbuseReport, AccessRuleRecord } from "@flowgate/protocol";

const MIN = 60_000;
const REASONS: AbuseReason[] = [
  "pow_failed",
  "captcha_failed",
  "rule_blocked",
  "rate_limited",
  "challenge_reuse",
];

export function seedAccessRules(now: number): AccessRuleRecord[] {
  const at = (min: number) => new Date(now + min * MIN).toISOString();
  const base = { createdBy: "omar.hassan" };
  return [
    {
      ...base,
      id: "101",
      roomId: null,
      priority: 10,
      action: "block",
      conditions: { cidrs: ["203.0.113.0/24", "198.51.100.17/32"], asns: [64496] },
      expiresAt: null,
      note: "Scraper farm seen during the Derby sale",
      revision: 1,
      createdAt: at(-3 * 24 * 60),
      recentHits: 1842,
    },
    {
      ...base,
      id: "102",
      roomId: "egypt-morocco",
      priority: 20,
      action: "challenge",
      conditions: { uaContains: ["python-requests", "curl/"] },
      expiresAt: at(2 * 24 * 60),
      note: "Scripted clients: CAPTCHA even in risk mode",
      revision: 1,
      createdAt: at(-26 * 60),
      recentHits: 311,
    },
    {
      ...base,
      id: "103",
      roomId: "ahly-zamalek",
      priority: 30,
      action: "challenge",
      conditions: { iphs: ["aB3dE6gH9jK2mN5pQ8sT1v"], countries: ["RU", "CN"] },
      expiresAt: null,
      note: null,
      revision: 1,
      createdAt: at(-5 * 60),
      recentHits: 0,
    },
    {
      ...base,
      id: "104",
      roomId: null,
      priority: 5,
      action: "allow",
      conditions: { cidrs: ["2001:db8:cafe::/48"] },
      expiresAt: at(7 * 24 * 60),
      note: "Partner network (corporate ticketing desk)",
      revision: 1,
      createdAt: at(-9 * 24 * 60),
      recentHits: 57,
    },
  ];
}

/** Deterministic per-minute abuse counts: a burst at the start of the window decaying over time. */
export function mockAbuseReport(rid: string, from: string, to: string): AbuseReport {
  const scale = rid === "egypt-morocco" ? 1 : rid === "ahly-zamalek" ? 0.35 : 0.08;
  const f = Math.floor(Date.parse(from) / MIN);
  const e = Math.floor(Date.parse(to) / MIN);
  const series: AbuseReport["series"] = [];
  for (let m = f; m < e; m++) {
    const wave = 0.55 + 0.45 * Math.sin(m / 17) * Math.cos(m / 41);
    const counts: AbuseReport["series"][number]["counts"] = {};
    REASONS.forEach((r, i) => {
      const w = [34, 9, 52, 22, 6][i] ?? 1;
      const n = Math.round(w * scale * wave * (0.6 + 0.4 * Math.sin(m / (3 + i) + i)));
      if (n > 0) counts[r] = n;
    });
    if (Object.keys(counts).length > 0)
      series.push({ minute: new Date(m * MIN).toISOString(), counts });
  }
  const top = (
    iph: string,
    country: string | null,
    total: number,
    byReason: AbuseReport["topPrefixes"][number]["byReason"],
  ) => ({
    iph,
    country,
    total: Math.round(total * scale * 10) || 1,
    byReason,
  });
  return {
    rid,
    from,
    to,
    series,
    topPrefixes: [
      top("aB3dE6gH9jK2mN5pQ8sT1v", "RU", 412, { rule_blocked: 300, pow_failed: 112 }),
      top("Qm9zNHhLcDJ3VHlFYzBkQQ", null, 268, { rate_limited: 190, challenge_reuse: 78 }),
      top("c2xvd2xvcmlzMDEyMzQ1Ng", "CN", 141, { captcha_failed: 141 }),
    ],
  };
}
