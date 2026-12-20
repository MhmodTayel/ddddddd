import type { ConfirmChannel } from "amqplib";
import type pg from "pg";
import type { Broker } from "./broker.ts";
import { FLOWGATE_EXCHANGE } from "./config.ts";
import type { Pino } from "./log.ts";
import type { Metrics } from "./metrics.ts";

interface OutboxRow {
  id: string;
  routing_key: string;
  payload: { id?: string; type?: string; at?: string };
}

export interface RelayOptions {
  pollMs: number;
  batch: number;
  maxBackoffMs?: number;
}

/**
 * Transactional-outbox relay: `event_outbox` rows → exchange `flowgate` (topic, durable), persistent,
 * publisher confirms; `sent_at` is set after the confirm. The batch is selected FOR UPDATE SKIP LOCKED
 * and the rows stay locked until the confirm, so replicas never publish the same row twice (a crash
 * between confirm and COMMIT still repeats it: consumers dedupe on the envelope id).
 */
export class OutboxRelay {
  private stopped = false;
  private wake: (() => void) | null = null;
  private channel: ConfirmChannel | null = null;
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly pool: pg.Pool,
    private readonly broker: Broker,
    private readonly metrics: Metrics,
    private readonly log: Pino,
    private readonly o: RelayOptions,
  ) {}

  start(): void {
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.loop;
    await this.channel?.close().catch(() => undefined);
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      let full = false;
      try {
        full = (await this.relayBatch()) >= this.o.batch;
        failures = 0;
      } catch (err) {
        failures++;
        this.metrics.outboxErrors++;
        this.channel = null;
        this.log.warn({ err, failures }, "outbox relay failed; backing off");
      }
      await this.updateLag().catch(() => undefined);
      if (full && failures === 0) continue;
      const delay =
        failures === 0
          ? this.o.pollMs
          : Math.min(this.o.maxBackoffMs ?? 10_000, this.o.pollMs * 2 ** Math.min(failures, 8));
      await this.sleep(delay);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      this.wake = done;
      function done() {
        clearTimeout(t);
        resolve();
      }
    });
  }

  private async confirmChannel(): Promise<ConfirmChannel> {
    if (this.channel) return this.channel;
    const conn = await this.broker.connection();
    const ch = await conn.createConfirmChannel();
    ch.on("error", () => {
      if (this.channel === ch) this.channel = null;
    });
    ch.on("close", () => {
      if (this.channel === ch) this.channel = null;
    });
    await ch.assertExchange(FLOWGATE_EXCHANGE, "topic", { durable: true });
    this.channel = ch;
    return ch;
  }

  /** Publishes up to `batch` pending rows; returns how many were sent. */
  async relayBatch(): Promise<number> {
    const client = await this.pool.connect();
    let ids: string[] = [];
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<OutboxRow>(
        `SELECT id, routing_key, payload FROM event_outbox
          WHERE sent_at IS NULL ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [this.o.batch],
      );
      if (rows.length === 0) {
        await client.query("COMMIT");
        return 0;
      }
      ids = rows.map((r) => r.id);
      const ch = await this.confirmChannel();
      for (const r of rows) await publishRow(ch, r);
      await ch.waitForConfirms();
      await client.query("UPDATE event_outbox SET sent_at = now() WHERE id = ANY($1::uuid[])", [
        ids,
      ]);
      await client.query("COMMIT");
      this.metrics.outboxPublished += rows.length;
      return rows.length;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (ids.length > 0) {
        await this.pool
          .query("UPDATE event_outbox SET attempts = attempts + 1 WHERE id = ANY($1::uuid[])", [
            ids,
          ])
          .catch(() => undefined);
      }
      throw e;
    } finally {
      client.release();
    }
  }

  private async updateLag(): Promise<void> {
    const { rows } = await this.pool.query<{ lag: number | null }>(
      "SELECT EXTRACT(EPOCH FROM (now() - min(created_at)))::float8 AS lag FROM event_outbox WHERE sent_at IS NULL",
    );
    this.metrics.outboxLagSeconds = Math.max(0, rows[0]?.lag ?? 0);
  }
}

async function publishRow(ch: ConfirmChannel, r: OutboxRow): Promise<void> {
  const body = Buffer.from(JSON.stringify(r.payload));
  const ok = ch.publish(FLOWGATE_EXCHANGE, r.routing_key, body, {
    persistent: true,
    contentType: "application/json",
    messageId: r.payload.id ?? r.id,
    ...(r.payload.type ? { type: r.payload.type } : {}),
    ...(r.payload.at && !Number.isNaN(Date.parse(r.payload.at))
      ? { timestamp: Math.floor(Date.parse(r.payload.at) / 1000) }
      : {}),
  });
  if (!ok) {
    await new Promise<void>((resolve, reject) => {
      const onClose = () => reject(new Error("channel closed while waiting for drain"));
      ch.once("close", onClose);
      ch.once("drain", () => {
        ch.off("close", onClose);
        resolve();
      });
    });
  }
}
