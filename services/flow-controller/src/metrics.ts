/** Hand-rolled Prometheus text exposition. */

interface RoomGauges {
  leading: boolean;
  theta: number;
  tickLagMs: number;
  tickDurationMs: number;
  phase: string;
}

export class Metrics {
  private rooms = new Map<string, RoomGauges>();
  private durSum = 0;
  private durCount = 0;
  tickErrors = 0;
  checkpointFailures = 0;
  checkpointsWritten = 0;

  updateRoom(rid: string, g: Partial<RoomGauges>): void {
    const cur = this.rooms.get(rid) ?? {
      leading: false,
      theta: 0,
      tickLagMs: 0,
      tickDurationMs: 0,
      phase: "unknown",
    };
    this.rooms.set(rid, { ...cur, ...g });
  }

  removeRoom(rid: string): void {
    this.rooms.delete(rid);
  }

  observeTick(durationMs: number): void {
    this.durSum += durationMs;
    this.durCount++;
  }

  roomsLed(): number {
    let n = 0;
    for (const g of this.rooms.values()) if (g.leading) n++;
    return n;
  }

  render(): string {
    const out: string[] = [];
    const metric = (name: string, help: string, type: string) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };
    const esc = (s: string) => s.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`));
    metric("flowgate_controller_rooms_led", "Rooms this replica currently leads", "gauge");
    out.push(`flowgate_controller_rooms_led ${this.roomsLed()}`);
    metric("flowgate_controller_tick_lag_ms", "Delay of the last tick vs its schedule", "gauge");
    for (const [rid, g] of this.rooms)
      if (g.leading) out.push(`flowgate_controller_tick_lag_ms{room="${esc(rid)}"} ${g.tickLagMs}`);
    metric("flowgate_controller_tick_duration_ms", "Duration of the last tick", "gauge");
    for (const [rid, g] of this.rooms)
      if (g.leading)
        out.push(`flowgate_controller_tick_duration_ms{room="${esc(rid)}"} ${g.tickDurationMs}`);
    metric("flowgate_controller_tick_duration_ms_total", "Sum of tick durations", "counter");
    out.push(`flowgate_controller_tick_duration_ms_total ${this.durSum}`);
    metric("flowgate_controller_ticks_total", "Ticks executed", "counter");
    out.push(`flowgate_controller_ticks_total ${this.durCount}`);
    metric("flowgate_controller_theta", "Current admission threshold", "gauge");
    for (const [rid, g] of this.rooms)
      if (g.leading) out.push(`flowgate_controller_theta{room="${esc(rid)}"} ${g.theta}`);
    metric("flowgate_controller_tick_errors_total", "Failed ticks", "counter");
    out.push(`flowgate_controller_tick_errors_total ${this.tickErrors}`);
    metric("flowgate_controller_checkpoints_total", "Checkpoints written to PostgreSQL", "counter");
    out.push(`flowgate_controller_checkpoints_total ${this.checkpointsWritten}`);
    metric("flowgate_controller_checkpoint_failures_total", "Failed checkpoints", "counter");
    out.push(`flowgate_controller_checkpoint_failures_total ${this.checkpointFailures}`);
    return `${out.join("\n")}\n`;
  }
}
