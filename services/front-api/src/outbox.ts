import type { Pool } from "pg";

export interface OutcomeRow {
  rid: string;
  qid: string;
  status: "redeemed" | "cancelled" | "completed" | "blocked";
  redirects: number;
  at: number; // epoch ms
}

export interface OutboxLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * In-memory batch flushed to `queue_item_outcome` every `intervalMs`.
 * `push` never blocks or throws. On failure the batch is retried; when the bounded buffer is
 * full the newest rows are dropped and counted.
 */
export class Outbox {
  private buffer: OutcomeRow[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  dropped = 0;

  constructor(
    private readonly pool: Pick<Pool, "query">,
    private readonly log: OutboxLogger,
    private readonly opts: { intervalMs?: number; maxBuffer?: number; batchSize?: number } = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.opts.intervalMs ?? 250);
    this.timer.unref();
  }

  push(row: OutcomeRow): void {
    if (this.buffer.length >= (this.opts.maxBuffer ?? 50_000)) {
      this.dropped++;
      if (this.dropped === 1 || this.dropped % 1000 === 0) {
        this.log.warn({ dropped: this.dropped }, "outbox full, dropping outcome rows");
      }
      return;
    }
    this.buffer.push(row);
  }

  get pending(): number {
    return this.buffer.length;
  }

  /** Flushes everything buffered (one batch at a time). Safe to call concurrently. */
  flush(): Promise<void> {
    this.flushing ??= this.drain().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async drain(): Promise<void> {
    const size = this.opts.batchSize ?? 1000;
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, size);
      try {
        await this.pool.query(
          `INSERT INTO queue_item_outcome (room_id, qid, status, redirects, at)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::timestamptz[])
           ON CONFLICT DO NOTHING`,
          [
            batch.map((r) => r.rid),
            batch.map((r) => r.qid),
            batch.map((r) => r.status),
            batch.map((r) => r.redirects),
            batch.map((r) => new Date(r.at).toISOString()),
          ],
        );
      } catch (e) {
        this.log.warn({ err: (e as Error).message, rows: batch.length }, "outbox flush failed");
        const room = (this.opts.maxBuffer ?? 50_000) - this.buffer.length;
        const keep = batch.slice(0, Math.max(0, room));
        this.dropped += batch.length - keep.length;
        this.buffer.unshift(...keep);
        return; // retry on the next interval
      }
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
}
