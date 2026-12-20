import type { AbuseReason } from "@flowgate/protocol";

/** One flushed batch: counts per (room, minute, iph, reason) and per (rule, room, minute). */
export interface AbuseBatch {
  counts: {
    rid: string;
    minute: Date;
    iph: string;
    country: string | null;
    reason: AbuseReason;
    count: number;
  }[];
  ruleHits: { ruleId: string; rid: string; minute: Date; count: number }[];
}

export interface AbuseLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface AbuseOptions {
  flushMs?: number;
  /** Distinct count keys held in memory; beyond this new keys are dropped (counted in `dropped`). */
  maxKeys?: number;
  /** A flush that takes longer is abandoned (its batch is lost) so the next one can run. */
  sinkTimeoutMs?: number;
  clock?: () => number;
}

interface Cell {
  rid: string;
  minute: number;
  iph: string;
  country: string | null;
  reason: AbuseReason;
  count: number;
}

const MINUTE = 60_000;

/**
 * Rejection counters for abuse analytics v1. `record` is a map increment (never I/O); a timer
 * flushes the whole map through `sink` (one batched upsert) every `flushMs`. Memory is bounded
 * by `maxKeys`; when PostgreSQL is slow or down, counts are dropped, never queued or awaited by
 * a request.
 */
export class AbuseAggregator {
  private cells = new Map<string, Cell>();
  private hits = new Map<string, { ruleId: string; rid: string; minute: number; count: number }>();
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private readonly clock: () => number;
  private readonly maxKeys: number;
  /** Counts lost to the bound or to failed/slow flushes (exposed for tests and logs). */
  dropped = 0;

  constructor(
    private readonly sink: (b: AbuseBatch) => Promise<void>,
    private readonly log: AbuseLogger,
    private readonly opts: AbuseOptions = {},
  ) {
    this.clock = opts.clock ?? Date.now;
    this.maxKeys = opts.maxKeys ?? 50_000;
  }

  start(): void {
    this.timer = setInterval(() => void this.flush(), this.opts.flushMs ?? 10_000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  record(
    rid: string,
    reason: AbuseReason,
    iph: string,
    country: string | null,
    ruleId?: string,
  ): void {
    const minute = Math.floor(this.clock() / MINUTE) * MINUTE;
    const key = `${minute}|${rid}|${iph}|${reason}`;
    const cell = this.cells.get(key);
    if (cell) cell.count++;
    else if (this.cells.size >= this.maxKeys) this.dropped++;
    else this.cells.set(key, { rid, minute, iph, country, reason, count: 1 });
    if (ruleId !== undefined) {
      const hk = `${minute}|${rid}|${ruleId}`;
      const h = this.hits.get(hk);
      if (h) h.count++;
      else if (this.hits.size < this.maxKeys) this.hits.set(hk, { ruleId, rid, minute, count: 1 });
    }
  }

  get pending(): number {
    return this.cells.size;
  }

  /** Swaps the maps out and sends them; failures and timeouts drop the batch. */
  async flush(): Promise<void> {
    if (this.flushing || (this.cells.size === 0 && this.hits.size === 0)) return;
    this.flushing = true;
    const cells = this.cells;
    const hits = this.hits;
    this.cells = new Map();
    this.hits = new Map();
    const batch: AbuseBatch = {
      counts: [...cells.values()].map((c) => ({ ...c, minute: new Date(c.minute) })),
      ruleHits: [...hits.values()].map((h) => ({ ...h, minute: new Date(h.minute) })),
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.sink(batch),
        new Promise<never>((_, rej) => {
          timer = setTimeout(
            () => rej(new Error("abuse flush timed out")),
            this.opts.sinkTimeoutMs ?? 5000,
          );
          timer.unref();
        }),
      ]);
    } catch (e) {
      for (const c of cells.values()) this.dropped += c.count;
      this.log.warn({ err: (e as Error).message, keys: cells.size }, "abuse flush failed; dropped");
    } finally {
      clearTimeout(timer);
      this.flushing = false;
    }
  }
}
