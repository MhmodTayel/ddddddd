import type { Channel, ConsumeMessage } from "amqplib";
import type { Broker } from "./broker.ts";
import { DEAD_QUEUE, DELIVERY_LIMIT, DLX_EXCHANGE, TAZKARTI_EXCHANGE } from "./config.ts";
import type { Pino } from "./log.ts";
import { ROUTING_KEYS } from "./messages.ts";
import type { Metrics } from "./metrics.ts";
import type { EventProcessor } from "./processor.ts";

export interface ConsumerOptions {
  queue: string;
  prefetch: number;
  concurrency: number;
  /** Delay before a failed message is returned to the queue (scaled by its delivery count). */
  retryDelayMs?: number;
}

/** Declares exchanges, the dead-letter path and the work queue (idempotent). */
export async function assertTopology(ch: Channel, queue: string): Promise<void> {
  await ch.assertExchange(TAZKARTI_EXCHANGE, "topic", { durable: true });
  await ch.assertExchange(DLX_EXCHANGE, "topic", { durable: true });
  await ch.assertQueue(DEAD_QUEUE, { durable: true, arguments: { "x-queue-type": "quorum" } });
  await ch.bindQueue(DEAD_QUEUE, DLX_EXCHANGE, "#");
  // Quorum queue: `x-delivery-limit` dead-letters a message returned more than DELIVERY_LIMIT times.
  await ch.assertQueue(queue, {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-dead-letter-exchange": DLX_EXCHANGE,
      "x-delivery-limit": DELIVERY_LIMIT,
    },
  });
  for (const key of ROUTING_KEYS) await ch.bindQueue(queue, TAZKARTI_EXCHANGE, key);
}

class Semaphore {
  private waiters: (() => void)[] = [];
  private free: number;
  constructor(n: number) {
    this.free = n;
  }
  async acquire(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((r) => this.waiters.push(r));
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.free++;
  }
}

/**
 * Consumes `queue` with manual acks. Malformed → reject without requeue (dead-lettered at once);
 * transient failures → delayed nack with requeue; after DELIVERY_LIMIT redeliveries → reject (dead-lettered).
 * Reconnects with backoff when the connection drops.
 */
export class Consumer {
  private stopped = false;
  private channel: Channel | null = null;
  private loop: Promise<void> = Promise.resolve();
  private readonly sem: Semaphore;
  private inflight = 0;
  ready = false;

  constructor(
    private readonly broker: Broker,
    private readonly processor: EventProcessor,
    private readonly metrics: Metrics,
    private readonly log: Pino,
    private readonly o: ConsumerOptions,
  ) {
    this.sem = new Semaphore(o.concurrency);
  }

  /** Resolves once the first subscription is active (or rejects if it cannot be set up at all). */
  async start(): Promise<void> {
    const first = new Promise<void>((resolve) => {
      this.loop = this.run(resolve);
    });
    await first;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    const ch = this.channel;
    this.channel = null;
    await ch?.close().catch(() => undefined);
    await this.loop;
    while (this.inflight > 0) await new Promise((r) => setTimeout(r, 20));
  }

  private async run(onFirstReady: () => void): Promise<void> {
    let failures = 0;
    while (!this.stopped) {
      try {
        const { closed } = await this.subscribe();
        failures = 0;
        onFirstReady();
        await closed;
      } catch (err) {
        failures++;
        this.log.warn({ err, failures }, "consumer setup failed");
      }
      this.ready = false;
      if (this.stopped) break;
      await new Promise((r) => setTimeout(r, Math.min(10_000, 250 * 2 ** Math.min(failures, 6))));
    }
    onFirstReady();
  }

  /** Subscribes; the returned promise settles when the channel closes. */
  private async subscribe(): Promise<{ closed: Promise<void> }> {
    const conn = await this.broker.connection();
    const ch = await conn.createChannel();
    const closed = new Promise<void>((resolve) => {
      ch.on("close", () => resolve());
      ch.on("error", (err: Error) => this.log.warn({ err }, "consumer channel error"));
    });
    await assertTopology(ch, this.o.queue);
    await ch.prefetch(this.o.prefetch);
    this.channel = ch;
    await ch.consume(this.o.queue, (m) => void this.onMessage(ch, m), { noAck: false });
    this.ready = true;
    this.log.info({ queue: this.o.queue }, "consuming");
    return { closed };
  }

  private async onMessage(ch: Channel, m: ConsumeMessage | null): Promise<void> {
    if (!m) return; // consumer cancelled by the broker
    this.inflight++;
    await this.sem.acquire();
    try {
      await this.handle(ch, m);
    } finally {
      this.sem.release();
      this.inflight--;
    }
  }

  private async handle(ch: Channel, m: ConsumeMessage): Promise<void> {
    const key = m.fields.routingKey;
    const safe = (fn: () => void) => {
      try {
        fn();
      } catch {
        // channel already closed: the broker redelivers
      }
    };
    try {
      const r = await this.processor.process(key, m.content);
      this.metrics.countConsumed(r.type, r.result);
      if (r.result === "invalid") {
        this.log.warn({ key, reason: r.detail }, "malformed event dead-lettered");
        safe(() => ch.reject(m, false));
      } else {
        safe(() => ch.ack(m));
      }
    } catch (err) {
      // RabbitMQ 4 quorum queues do not count AMQP 0-9-1 requeues toward `x-delivery-limit`, so the
      // redelivery limit is enforced here from the broker's `x-acquired-count` header.
      const h = m.properties.headers ?? {};
      const deliveries = Number(h["x-acquired-count"] ?? h["x-delivery-count"] ?? 0) || 0;
      if (deliveries >= DELIVERY_LIMIT) {
        this.metrics.countConsumed(key, "dead");
        this.log.error({ err, key, deliveries }, "event failed too often; dead-lettered");
        safe(() => ch.reject(m, false));
        return;
      }
      this.metrics.countConsumed(key, "retry");
      this.log.warn({ err, key, deliveries }, "event processing failed; requeueing");
      const delay = Math.min(5_000, (this.o.retryDelayMs ?? 500) * (deliveries + 1));
      await new Promise((r) => setTimeout(r, delay));
      safe(() => ch.nack(m, false, true));
    }
  }
}
