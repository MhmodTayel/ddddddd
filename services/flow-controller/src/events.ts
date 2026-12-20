import { createHash } from "node:crypto";
import type { EventEnvelope } from "@flowgate/protocol";
import type pg from "pg";
import type { Logger } from "pino";

/**
 * Deterministic UUID (version 5 layout, SHA-256 based) for an event key such as `rid|epoch|to|at`.
 * The outbox `id` is the primary key, so the same logical event written twice (a retry, or two
 * replicas racing) lands once; consumers dedupe on the same id.
 */
export function eventId(key: string): string {
  const h = createHash("sha256").update(`flowgate-event:${key}`).digest();
  h[6] = ((h[6] as number) & 0x0f) | 0x50;
  h[8] = ((h[8] as number) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export interface OutboxEvent {
  routingKey: string;
  envelope: EventEnvelope<string, unknown>;
}

const MAX_PENDING = 20_000;

/**
 * Transactional-outbox writer (event_outbox, relayed to RabbitMQ by event-bridge). `add` never blocks or
 * throws; `flush` inserts in batches with `ON CONFLICT (id) DO NOTHING` and keeps rows in memory on
 * failure, so a PostgreSQL outage delays events but never delays a tick.
 */
export class OutboxWriter {
  private buffer: OutboxEvent[] = [];
  private flushing: Promise<void> | null = null;
  dropped = 0;

  constructor(
    private readonly pool: Pick<pg.Pool, "query">,
    private readonly log: Logger,
  ) {}

  get pending(): number {
    return this.buffer.length;
  }

  add(e: OutboxEvent): void {
    if (this.buffer.length >= MAX_PENDING) {
      this.dropped++;
      if (this.dropped === 1 || this.dropped % 1000 === 0) {
        this.log.warn({ dropped: this.dropped }, "event outbox buffer full; dropping events");
      }
      return;
    }
    this.buffer.push(e);
  }

  /** Safe to call concurrently; returns when the buffer was drained or a batch failed. */
  flush(): Promise<void> {
    this.flushing ??= this.drain().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async drain(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, 500);
      try {
        await this.pool.query(
          `INSERT INTO event_outbox (id, routing_key, payload)
           SELECT * FROM unnest($1::uuid[], $2::text[], $3::jsonb[])
           ON CONFLICT (id) DO NOTHING`,
          [
            batch.map((e) => e.envelope.id),
            batch.map((e) => e.routingKey),
            batch.map((e) => JSON.stringify(e.envelope)),
          ],
        );
      } catch (err) {
        this.log.warn({ err, rows: batch.length }, "event outbox write failed; will retry");
        this.buffer.unshift(...batch);
        return;
      }
    }
  }
}

export const envelope = <T extends string, D>(
  id: string,
  type: T,
  atMs: number,
  data: D,
): EventEnvelope<T, D> => ({ id, type, at: new Date(atMs).toISOString(), data });
