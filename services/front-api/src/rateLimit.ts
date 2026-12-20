/** 1 request per window per key, in memory, bounded (oldest keys evicted first). */
export class KeyedRateLimiter {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys: number,
    private readonly clock: () => number,
  ) {}

  /** Returns 0 when allowed (and records the hit), else the milliseconds to wait. */
  hit(key: string): number {
    const now = this.clock();
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.windowMs) return this.windowMs - (now - prev);
    this.last.delete(key);
    this.last.set(key, now);
    if (this.last.size > this.maxKeys) {
      const oldest = this.last.keys().next().value;
      if (oldest !== undefined) this.last.delete(oldest);
    }
    return 0;
  }
}
