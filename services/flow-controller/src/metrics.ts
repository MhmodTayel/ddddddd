/**
 * Hand-rolled Prometheus text exposition. Names and labels follow the contract in
 * docs/queue-it-research/60-scalability-infrastructure-deployment.md §5.1; the label for a room is
 * `rid`. Per-room gauges are only rendered while this replica leads the room.
 */

const REDIS_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

export interface RoomGauges {
  leading: boolean;
  theta: number;
  waiting: number;
  outflowTargetPerMin: number;
  outflowEffectivePerMin: number;
  noshowRatio: number;
  tickLagMs: number;
  tickDurationMs: number;
  phase: string;
  /** Safety-net rooms only: 1 while the queue is active, 0 while dormant; null for other rooms. */
  safetyNetActive: number | null;
  /** Safety-net rooms only: try-pass inflow over the last window (as seen by the last tick). */
  safetyNetInflow: number | null;
  /** Dynamic-outflow rooms only (wave 6): the effective AIMD value, and 1 while health is stale. */
  dynamicOutflowPerMin: number | null;
  dynamicOutflowStale: number | null;
}

const EMPTY: RoomGauges = {
  leading: false,
  theta: 0,
  waiting: 0,
  outflowTargetPerMin: 0,
  outflowEffectivePerMin: 0,
  noshowRatio: 0,
  tickLagMs: 0,
  tickDurationMs: 0,
  phase: "unknown",
  safetyNetActive: null,
  safetyNetInflow: null,
  dynamicOutflowPerMin: null,
  dynamicOutflowStale: null,
};

const esc = (s: string) => s.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`));
const lbl = (labels: Record<string, string>) => {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};

interface HistSeries {
  labels: Record<string, string>;
  counts: number[];
  sum: number;
  count: number;
}

export class Metrics {
  private rooms = new Map<string, RoomGauges>();
  /** Lease changes survive `removeRoom` (counters never go backwards while the process lives). */
  private leaseChanges = new Map<string, number>();
  /** Safety-net transitions per room and direction; survive `removeRoom` like lease changes. */
  private safetyTransitions = new Map<string, { rid: string; to: string; n: number }>();
  private redisHist = new Map<string, HistSeries>();
  private redisErrs = new Map<string, { labels: Record<string, string>; n: number }>();
  private tickDurSum = 0;
  private tickDurCount = 0;
  tickErrors = 0;
  checkpointFailures = 0;
  checkpointsWritten = 0;
  /** Review H8: WAIT returned fewer acked replicas than required. */
  waitShort = 0;
  /** Review H8: lease acquisitions that found Redis behind the checkpoint and applied the floors. */
  failoverFloors = 0;
  /** Review H11: outcome stream entries moved to PostgreSQL. */
  outcomesDrained = 0;

  updateRoom(rid: string, g: Partial<RoomGauges>): void {
    const cur = this.rooms.get(rid) ?? EMPTY;
    if (g.leading !== undefined && g.leading !== cur.leading) {
      this.leaseChanges.set(rid, (this.leaseChanges.get(rid) ?? 0) + 1);
    }
    this.rooms.set(rid, { ...cur, ...g });
  }

  removeRoom(rid: string): void {
    const cur = this.rooms.get(rid);
    if (cur?.leading) this.leaseChanges.set(rid, (this.leaseChanges.get(rid) ?? 0) + 1);
    this.rooms.delete(rid);
  }

  countSafetyNetTransition(rid: string, to: "active" | "dormant"): void {
    const k = `${rid}\u0000${to}`;
    const cur = this.safetyTransitions.get(k) ?? { rid, to, n: 0 };
    cur.n++;
    this.safetyTransitions.set(k, cur);
  }

  observeTick(durationMs: number): void {
    this.tickDurSum += durationMs;
    this.tickDurCount++;
  }

  roomsLed(): number {
    let n = 0;
    for (const g of this.rooms.values()) if (g.leading) n++;
    return n;
  }

  /** Times one Redis script call on `instance`; failures are counted and rethrown. */
  async timeScript<T>(instance: string, script: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } catch (e) {
      const k = `${instance}\u0000${script}`;
      const cur = this.redisErrs.get(k) ?? { labels: { instance, script }, n: 0 };
      cur.n++;
      this.redisErrs.set(k, cur);
      throw e;
    } finally {
      this.observeRedis(instance, script, (performance.now() - t0) / 1000);
    }
  }

  private observeRedis(instance: string, script: string, seconds: number): void {
    const k = `${instance}\u0000${script}`;
    let s = this.redisHist.get(k);
    if (!s) {
      s = { labels: { instance, script }, counts: REDIS_BUCKETS.map(() => 0), sum: 0, count: 0 };
      this.redisHist.set(k, s);
    }
    REDIS_BUCKETS.forEach((le, i) => {
      if (seconds <= le) (s.counts[i] as number)++;
    });
    s.sum += seconds;
    s.count++;
  }

  render(): string {
    const out: string[] = [];
    const head = (name: string, help: string, type: string) =>
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    const perRoom = (
      name: string,
      help: string,
      pick: (g: RoomGauges) => number,
      type = "gauge",
    ) => {
      head(name, help, type);
      for (const [rid, g] of this.rooms)
        if (g.leading) out.push(`${name}${lbl({ rid })} ${pick(g)}`);
    };

    perRoom("flowgate_room_theta", "Current admission threshold", (g) => g.theta);
    perRoom(
      "flowgate_room_waiting",
      "Visitors still waiting: (cohortN - admittedCohort) + (seq - admittedSeq)",
      (g) => g.waiting,
    );
    perRoom(
      "flowgate_room_outflow_target_per_min",
      "Configured outflow",
      (g) => g.outflowTargetPerMin,
    );
    perRoom(
      "flowgate_room_outflow_effective_per_min",
      "Admitted positions per minute (EWMA)",
      (g) => g.outflowEffectivePerMin,
    );
    perRoom(
      "flowgate_room_noshow_ratio",
      "Share of the last 60 s target that was not redeemed",
      (g) => g.noshowRatio,
    );
    perRoom(
      "flowgate_controller_tick_lag_seconds",
      "Delay of the last tick vs its schedule",
      (g) => g.tickLagMs / 1000,
    );
    head(
      "flowgate_safetynet_active",
      "Safety-net rooms: 1 while the queue is active, 0 while dormant",
      "gauge",
    );
    for (const [rid, g] of this.rooms)
      if (g.leading && g.safetyNetActive !== null)
        out.push(`flowgate_safetynet_active${lbl({ rid })} ${g.safetyNetActive}`);
    head(
      "flowgate_safetynet_inflow",
      "Safety-net rooms: try-pass calls over the last window (60 s), the activation signal",
      "gauge",
    );
    for (const [rid, g] of this.rooms)
      if (g.leading && g.safetyNetInflow !== null)
        out.push(`flowgate_safetynet_inflow${lbl({ rid })} ${g.safetyNetInflow}`);
    head(
      "flowgate_safetynet_transitions_total",
      "Safety-net activations (to=active) and deactivations (to=dormant)",
      "counter",
    );
    for (const t of this.safetyTransitions.values())
      out.push(`flowgate_safetynet_transitions_total${lbl({ rid: t.rid, to: t.to })} ${t.n}`);
    head(
      "flowgate_dynamic_outflow_per_min",
      "Dynamic-outflow rooms: the effective (AIMD) outflow per minute",
      "gauge",
    );
    for (const [rid, g] of this.rooms)
      if (g.leading && g.dynamicOutflowPerMin !== null)
        out.push(`flowgate_dynamic_outflow_per_min${lbl({ rid })} ${g.dynamicOutflowPerMin}`);
    head(
      "flowgate_dynamic_outflow_stale",
      "Dynamic-outflow rooms: 1 while checkout health is missing or older than staleAfterSec (AIMD holds)",
      "gauge",
    );
    for (const [rid, g] of this.rooms)
      if (g.leading && g.dynamicOutflowStale !== null)
        out.push(`flowgate_dynamic_outflow_stale${lbl({ rid })} ${g.dynamicOutflowStale}`);
    head("flowgate_controller_leading", "1 while this replica leads the room", "gauge");
    for (const [rid, g] of this.rooms)
      out.push(`flowgate_controller_leading${lbl({ rid })} ${g.leading ? 1 : 0}`);
    head("flowgate_controller_lease_changes_total", "Leadership gained or lost", "counter");
    for (const [rid, n] of this.leaseChanges)
      out.push(`flowgate_controller_lease_changes_total${lbl({ rid })} ${n}`);
    head("flowgate_checkpoint_failures_total", "Failed checkpoints", "counter");
    out.push(`flowgate_checkpoint_failures_total ${this.checkpointFailures}`);

    head(
      "flowgate_redis_command_duration_seconds",
      "Redis script round-trip duration",
      "histogram",
    );
    for (const s of this.redisHist.values()) {
      REDIS_BUCKETS.forEach((le, i) => {
        const l = lbl({ ...s.labels, le: String(le) });
        out.push(`flowgate_redis_command_duration_seconds_bucket${l} ${s.counts[i]}`);
      });
      out.push(
        `flowgate_redis_command_duration_seconds_bucket${lbl({ ...s.labels, le: "+Inf" })} ${s.count}`,
        `flowgate_redis_command_duration_seconds_sum${lbl(s.labels)} ${s.sum}`,
        `flowgate_redis_command_duration_seconds_count${lbl(s.labels)} ${s.count}`,
      );
    }
    head("flowgate_redis_errors_total", "Failed Redis script calls", "counter");
    for (const e of this.redisErrs.values())
      out.push(`flowgate_redis_errors_total${lbl(e.labels)} ${e.n}`);

    // Controller extras (not part of the §5.1 contract).
    head("flowgate_controller_rooms_led", "Rooms this replica currently leads", "gauge");
    out.push(`flowgate_controller_rooms_led ${this.roomsLed()}`);
    head("flowgate_controller_ticks_total", "Ticks executed", "counter");
    out.push(`flowgate_controller_ticks_total ${this.tickDurCount}`);
    head("flowgate_controller_tick_duration_seconds_sum", "Sum of tick durations", "counter");
    out.push(`flowgate_controller_tick_duration_seconds_sum ${this.tickDurSum / 1000}`);
    head("flowgate_controller_tick_errors_total", "Failed ticks", "counter");
    out.push(`flowgate_controller_tick_errors_total ${this.tickErrors}`);
    head("flowgate_controller_checkpoints_total", "Checkpoints written to PostgreSQL", "counter");
    out.push(`flowgate_controller_checkpoints_total ${this.checkpointsWritten}`);
    head(
      "flowgate_controller_wait_short_total",
      "WAIT calls where fewer replicas acked than required (ADR-0009)",
      "counter",
    );
    out.push(`flowgate_controller_wait_short_total ${this.waitShort}`);
    head(
      "flowgate_controller_failover_floors_total",
      "Lease acquisitions that found Redis behind the checkpoint and applied the restore floors",
      "counter",
    );
    out.push(`flowgate_controller_failover_floors_total ${this.failoverFloors}`);
    head(
      "flowgate_controller_outcomes_drained_total",
      "Queue-item outcomes moved from the Redis stream to PostgreSQL",
      "counter",
    );
    out.push(`flowgate_controller_outcomes_drained_total ${this.outcomesDrained}`);
    return `${out.join("\n")}\n`;
  }
}
