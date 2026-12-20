/**
 * Hand-rolled Prometheus text exposition for the Front API (names and labels are the contract in
 * docs/queue-it-research/60-scalability-infrastructure-deployment.md §5.1). Labels never carry
 * visitor data; `rid` is only used for rooms that exist (callers pass `_unknown` otherwise).
 */

export const UNKNOWN_RID = "_unknown";
export const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5];
const REDIS_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

type Labels = Record<string, string>;

const esc = (s: string) => s.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`));
const fmt = (labels: Labels, extra?: Labels) => {
  const all = { ...labels, ...extra };
  const parts = Object.entries(all).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};
const keyOf = (labels: Labels) => JSON.stringify(Object.entries(labels).sort());

export class Counter {
  private readonly series = new Map<string, { labels: Labels; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1): void {
    const k = keyOf(labels);
    const s = this.series.get(k);
    if (s) s.value += by;
    else this.series.set(k, { labels, value: by });
  }
  render(out: string[]): void {
    out.push(`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`);
    for (const s of this.series.values()) out.push(`${this.name}${fmt(s.labels)} ${s.value}`);
  }
}

export class Histogram {
  private readonly series = new Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: number[],
  ) {}
  observe(labels: Labels, seconds: number): void {
    const k = keyOf(labels);
    let s = this.series.get(k);
    if (!s) {
      s = { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.series.set(k, s);
    }
    this.buckets.forEach((le, i) => {
      if (seconds <= le) (s.counts[i] as number)++;
    });
    s.sum += seconds;
    s.count++;
  }
  render(out: string[]): void {
    out.push(`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`);
    for (const s of this.series.values()) {
      this.buckets.forEach((le, i) => {
        out.push(`${this.name}_bucket${fmt(s.labels, { le: String(le) })} ${s.counts[i]}`);
      });
      out.push(`${this.name}_bucket${fmt(s.labels, { le: "+Inf" })} ${s.count}`);
      out.push(`${this.name}_sum${fmt(s.labels)} ${s.sum}`);
      out.push(`${this.name}_count${fmt(s.labels)} ${s.count}`);
    }
  }
}

export type EnqueueResult =
  "ok" | "existing" | "challenge_failed" | "captcha_required" | "closed" | "blocked";
export type RedeemResult = "ok" | "not_yet" | "throttled" | "expired" | "invalid";
export type FailClosedReason = "no_state" | "redis_error" | "directory_unavailable";

export class FrontMetrics {
  readonly httpRequests = new Counter("flowgate_http_requests_total", "HTTP requests");
  readonly httpDuration = new Histogram(
    "flowgate_http_request_duration_seconds",
    "HTTP request duration",
    HTTP_BUCKETS,
  );
  readonly enqueue = new Counter("flowgate_enqueue_total", "Enqueue attempts by result");
  readonly redeem = new Counter("flowgate_redeem_total", "Redeem attempts by result");
  readonly failClosed = new Counter(
    "flowgate_fail_closed_total",
    "Requests refused because room state or Redis was unavailable",
  );
  readonly redisDuration = new Histogram(
    "flowgate_redis_command_duration_seconds",
    "Redis script round-trip duration",
    REDIS_BUCKETS,
  );
  readonly tryPass = new Counter(
    "flowgate_try_pass_total",
    "Safety-net try-pass answers by decision",
  );
  readonly shed = new Counter(
    "flowgate_shed_total",
    "Data-plane requests answered 429 because the per-instance in-flight limit was reached",
  );
  readonly integrationStale = new Counter(
    "flowgate_integration_config_stale_total",
    "Integration config reads answered from the last good row because PostgreSQL failed (Review H2)",
  );
  readonly identity = new Counter(
    "flowgate_identity_total",
    "Enqueue identity resolution in rooms that use the login, by source (jwt, handoff, none, invalid)",
  );
  readonly captchaFailOpen = new Counter(
    "flowgate_captcha_fail_open_total",
    "Visitors let through because the CAPTCHA verifier was unavailable (FRONT_CAPTCHA_FAIL_POLICY=open)",
  );
  readonly redisErrors = new Counter("flowgate_redis_errors_total", "Failed Redis script calls");

  render(): string {
    const out: string[] = [];
    for (const m of [
      this.httpRequests,
      this.httpDuration,
      this.enqueue,
      this.redeem,
      this.failClosed,
      this.redisDuration,
      this.redisErrors,
      this.shed,
      this.integrationStale,
      this.tryPass,
      this.identity,
      this.captchaFailOpen,
    ])
      m.render(out);
    return `${out.join("\n")}\n`;
  }
}
