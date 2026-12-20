import type { BackendHealth, RoomReport, RoomStatsMinute } from "@flowgate/protocol";

const MIN = 60_000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Random bytes from WebCrypto (Node 22 and browsers). */
export function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/** A 10-character Crockford base32 invite code (50 random bits), like the API's `generate`. */
export function randomCode(): string {
  const b = randomBytes(10);
  let s = "";
  for (const x of b) s += CROCKFORD[x & 31];
  return s;
}

const b64u = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** A realistic-looking (unsigned) invite token for the mock; the real ones are Ed25519 JWS. */
export function fakeInviteToken(rid: string, exp: number): string {
  const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ alg: "EdDSA", kid: "mock", typ: "flowgate-inv+jws" });
  const body = enc({ rid, ih: b64u(randomBytes(32)), exp, iat: Math.floor(Date.now() / 1000) });
  return `${head}.${body}.${b64u(randomBytes(64))}`;
}

/** Latest health per back end the mock knows (`at` is relative to `now`). */
export function seedBackendHealth(now: number): Omit<BackendHealth, "roomIds">[] {
  const at = (sec: number) => new Date(now - sec * 1000).toISOString();
  return [
    { backend: "checkout-main", p95Ms: 640, errorRate: 0.004, at: at(7) },
    { backend: "checkout-presale", p95Ms: 1480, errorRate: 0.031, at: at(11) },
    { backend: "checkout-cup", p95Ms: 520, errorRate: 0.002, at: at(260) },
  ];
}

/**
 * Deterministic per-minute rows for a live room: AIMD sawtooth for the target when `dynamic`
 * (additive-looking growth, a ×0.7 cut every ~25 minutes), the fixed outflow otherwise.
 */
export function mockReportMinutes(
  rid: string,
  opts: { now: number; minutes: number; outflow: number; dynamic: boolean },
): RoomStatsMinute[] {
  const end = Math.floor(opts.now / MIN) * MIN;
  const out: RoomStatsMinute[] = [];
  let target = opts.dynamic ? Math.round(opts.outflow * 0.7) : opts.outflow;
  let queue = 0;
  for (let i = 0; i < opts.minutes; i++) {
    const at = end - (opts.minutes - 1 - i) * MIN;
    if (opts.dynamic) {
      target =
        i % 25 === 24
          ? Math.round(target * 0.7)
          : Math.min(opts.outflow * 2, Math.round(target * 1.06));
    }
    const wob = Math.sin(i / 3.1) * 0.5 + Math.sin(i / 1.3) * 0.5;
    const eff = Math.max(0, Math.round(target * (0.965 + 0.03 * wob)));
    const inflow = Math.round(
      opts.outflow * (i < 20 ? 2.6 - i * 0.05 : 1.15 + 0.2 * Math.sin(i / 9)),
    );
    queue = Math.max(0, queue + inflow - eff);
    out.push({
      roomId: rid,
      minute: new Date(at).toISOString(),
      enqueued: inflow,
      redeemed: eff,
      cancelled: Math.round(inflow * 0.012),
      completed: Math.round(eff * 0.82),
      rejectedPow: Math.round(inflow * 0.01),
      rejectedCaptcha: Math.round(inflow * 0.003),
      rejectedRule: Math.round(inflow * 0.004),
      queueSize: queue,
      theta: 2 ** 52 + i * 1000,
      outflowTargetPerMin: target,
      outflowEffectivePerMin: eff,
      redeemThrottled: Math.max(0, Math.round(40 + 30 * wob)),
      waitP50Sec: eff > 0 ? Math.round(30 + (queue / Math.max(1, eff)) * 60 * 0.5) : null,
      waitP95Sec: eff > 0 ? Math.round(60 + (queue / Math.max(1, eff)) * 60 * 1.4) : null,
    });
  }
  return out;
}

/** Totals and wait percentiles from per-minute rows (a stand-in for the API's PostgreSQL aggregate). */
export function summarizeMinutes(
  rid: string,
  minutes: RoomStatsMinute[],
  range: { from?: string | undefined; to?: string | undefined },
): RoomReport {
  const sum = (k: "enqueued" | "redeemed" | "cancelled" | "completed") =>
    minutes.reduce((s, m) => s + m[k], 0);
  const p50s = minutes.map((m) => m.waitP50Sec).filter((x): x is number => x !== null);
  const p95s = minutes.map((m) => m.waitP95Sec).filter((x): x is number => x !== null);
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? (s[Math.floor((s.length - 1) / 2)] as number) : null;
  };
  return {
    rid,
    from: range.from ?? minutes[0]?.minute ?? null,
    to: range.to ?? minutes[minutes.length - 1]?.minute ?? null,
    totals: {
      enqueued: sum("enqueued"),
      redeemed: sum("redeemed"),
      cancelled: sum("cancelled"),
      completed: sum("completed"),
      rejected: minutes.reduce((s, m) => s + m.rejectedPow + m.rejectedCaptcha + m.rejectedRule, 0),
      peakQueueSize: Math.max(0, ...minutes.map((m) => m.queueSize)),
    },
    waitSec: {
      p50: median(p50s),
      p95: median(p95s) === null ? null : Math.max(...p95s),
      max: p95s.length ? Math.round(Math.max(...p95s) * 1.6) : null,
    },
    minutes,
  };
}
