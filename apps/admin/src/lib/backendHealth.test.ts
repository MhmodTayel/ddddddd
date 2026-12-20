import { describe, expect, it } from "vitest";
import { judgeBackend } from "./backendHealth.ts";

const NOW = Date.parse("2027-01-01T10:00:00.000Z");
const cfg = { backend: "co", sloP95Ms: 1000, sloErrorRate: 0.02, staleAfterSec: 60 };
const h = (over: Partial<{ p95Ms: number; errorRate: number; ageSec: number }> = {}) => [
  {
    backend: "co",
    p95Ms: over.p95Ms ?? 500,
    errorRate: over.errorRate ?? 0.01,
    at: new Date(NOW - (over.ageSec ?? 5) * 1000).toISOString(),
    roomIds: ["r"],
  },
];

describe("judgeBackend", () => {
  it("is ok within both SLOs and fresh", () => {
    const v = judgeBackend(h(), cfg, NOW);
    expect(v).toMatchObject({ verdict: "ok", ageSec: 5, p95Ok: true, errorOk: true });
  });
  it("treats the SLO limits as inclusive", () => {
    expect(judgeBackend(h({ p95Ms: 1000, errorRate: 0.02 }), cfg, NOW).verdict).toBe("ok");
  });
  it("breaches on p95 or on error rate", () => {
    const a = judgeBackend(h({ p95Ms: 1001 }), cfg, NOW);
    expect(a).toMatchObject({ verdict: "breach", p95Ok: false, errorOk: true });
    const b = judgeBackend(h({ errorRate: 0.05 }), cfg, NOW);
    expect(b).toMatchObject({ verdict: "breach", p95Ok: true, errorOk: false });
  });
  it("is stale once older than staleAfterSec, whatever the numbers", () => {
    expect(judgeBackend(h({ ageSec: 60 }), cfg, NOW).verdict).toBe("ok");
    expect(judgeBackend(h({ ageSec: 61 }), cfg, NOW).verdict).toBe("stale");
    expect(judgeBackend(h({ ageSec: 600, p95Ms: 9999 }), cfg, NOW).verdict).toBe("stale");
  });
  it("has no data for an unknown back end or before the first load", () => {
    expect(judgeBackend(h(), { ...cfg, backend: "other" }, NOW).verdict).toBe("nodata");
    expect(judgeBackend(null, cfg, NOW)).toMatchObject({ verdict: "nodata", health: null });
  });
  it("a future timestamp counts as age 0, an invalid one as stale", () => {
    expect(judgeBackend(h({ ageSec: -30 }), cfg, NOW).ageSec).toBe(0);
    const bad = [{ ...(h()[0] as ReturnType<typeof h>[number]), at: "nope" }];
    expect(judgeBackend(bad, cfg, NOW).verdict).toBe("stale");
  });
});
