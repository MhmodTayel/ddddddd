/** Hand-rolled Prometheus text exposition (doc 60 §5.1, event-bridge). */

export type ConsumeResult = "ok" | "duplicate" | "no_room" | "invalid" | "retry" | "dead";

const esc = (s: string) => s.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`));

export class Metrics {
  private consumed = new Map<string, { type: string; result: string; n: number }>();
  outboxPublished = 0;
  outboxErrors = 0;
  /** Age of the oldest unsent outbox row, seconds (0 when the outbox is empty). */
  outboxLagSeconds = 0;

  countConsumed(type: string, result: ConsumeResult): void {
    const k = `${type}\u0000${result}`;
    const cur = this.consumed.get(k) ?? { type, result, n: 0 };
    cur.n++;
    this.consumed.set(k, cur);
  }

  render(): string {
    const out: string[] = [];
    const head = (name: string, help: string, type: string) =>
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    head("flowgate_events_consumed_total", "Consumed domain events by type and result", "counter");
    for (const c of this.consumed.values())
      out.push(
        `flowgate_events_consumed_total{type="${esc(c.type)}",result="${esc(c.result)}"} ${c.n}`,
      );
    head("flowgate_outbox_published_total", "Outbox rows published to RabbitMQ", "counter");
    out.push(`flowgate_outbox_published_total ${this.outboxPublished}`);
    head("flowgate_outbox_lag_seconds", "Age of the oldest unsent outbox row", "gauge");
    out.push(`flowgate_outbox_lag_seconds ${this.outboxLagSeconds}`);
    head("flowgate_outbox_errors_total", "Failed outbox relay attempts", "counter");
    out.push(`flowgate_outbox_errors_total ${this.outboxErrors}`);
    return `${out.join("\n")}\n`;
  }
}
