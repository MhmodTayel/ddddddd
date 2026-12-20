import { describe, expect, it } from "vitest";
import { AbuseAggregator, type AbuseBatch } from "../src/abuse.ts";

const log = { warn: () => {} };
const M0 = Date.parse("2030-01-01T10:00:30Z");

function make(opts: ConstructorParameters<typeof AbuseAggregator>[2] = {}) {
  const batches: AbuseBatch[] = [];
  const clock = { now: M0 };
  const agg = new AbuseAggregator(
    async (b) => {
      batches.push(b);
    },
    log,
    { clock: () => clock.now, ...opts },
  );
  return { agg, batches, clock };
}

describe("AbuseAggregator", () => {
  it("aggregates per (room, minute, iph, reason) and per rule; flush swaps the maps", async () => {
    const { agg, batches, clock } = make();
    agg.record("r1", "pow_failed", "ip1", "EG");
    agg.record("r1", "pow_failed", "ip1", "EG");
    agg.record("r1", "rule_blocked", "ip1", "EG", "7");
    agg.record("r2", "pow_failed", "ip1", null);
    clock.now += 60_000;
    agg.record("r1", "pow_failed", "ip1", "EG");
    expect(batches).toHaveLength(0); // nothing is written until flush
    await agg.flush();
    expect(batches).toHaveLength(1);
    const counts = batches[0]?.counts ?? [];
    const find = (rid: string, reason: string, min: number) =>
      counts.find((c) => c.rid === rid && c.reason === reason && c.minute.getTime() === min);
    const m0 = Math.floor(M0 / 60_000) * 60_000;
    expect(find("r1", "pow_failed", m0)?.count).toBe(2);
    expect(find("r1", "pow_failed", m0 + 60_000)?.count).toBe(1);
    expect(find("r1", "rule_blocked", m0)?.count).toBe(1);
    expect(find("r2", "pow_failed", m0)?.country).toBeNull();
    expect(batches[0]?.ruleHits).toEqual([
      { ruleId: "7", rid: "r1", minute: new Date(m0), count: 1 },
    ]);
    expect(agg.pending).toBe(0);
    await agg.flush(); // empty: no sink call
    expect(batches).toHaveLength(1);
  });

  it("bounds memory: new keys beyond maxKeys are dropped, existing keys keep counting", () => {
    const { agg } = make({ maxKeys: 2 });
    agg.record("r", "pow_failed", "a", null);
    agg.record("r", "pow_failed", "b", null);
    agg.record("r", "pow_failed", "c", null);
    agg.record("r", "pow_failed", "a", null);
    expect(agg.pending).toBe(2);
    expect(agg.dropped).toBe(1);
  });

  it("a failing sink drops the batch instead of retaining or throwing", async () => {
    const agg = new AbuseAggregator(async () => {
      throw new Error("pg down");
    }, log);
    agg.record("r", "pow_failed", "a", null);
    agg.record("r", "pow_failed", "a", null);
    await expect(agg.flush()).resolves.toBeUndefined();
    expect(agg.pending).toBe(0);
    expect(agg.dropped).toBe(2);
  });

  it("a slow sink is abandoned after the timeout and record() never waits for it", async () => {
    let release: () => void = () => {};
    const agg = new AbuseAggregator(() => new Promise<void>((r) => (release = r)), log, {
      sinkTimeoutMs: 30,
    });
    agg.record("r", "pow_failed", "a", null);
    const t0 = Date.now();
    const flushing = agg.flush();
    agg.record("r", "pow_failed", "b", null); // returns immediately while the flush is in flight
    expect(Date.now() - t0).toBeLessThan(25);
    await flushing;
    expect(agg.dropped).toBe(1);
    expect(agg.pending).toBe(1); // the new count survives for the next flush
    release();
  });

  it("close() flushes what is left", async () => {
    const { agg, batches } = make();
    agg.start();
    agg.record("r", "challenge_reuse", "a", null);
    await agg.close();
    expect(batches).toHaveLength(1);
  });
});
