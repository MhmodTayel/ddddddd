import { randomBytes, randomUUID } from "node:crypto";
import { deterministicQid, hashIdentity } from "@flowgate/protocol/node";
import { RedisPool } from "@flowgate/redis-pool";
import {
  createRoom,
  deleteRoom,
  enqueue,
  itemKey,
  registerScripts,
  roomKeys,
} from "@flowgate/redis-scripts";
import type { Channel, ChannelModel } from "amqplib";
import amqp from "amqplib";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Broker,
  Consumer,
  DLX_EXCHANGE,
  EventProcessor,
  FLOWGATE_EXCHANGE,
  Metrics,
  OutboxRelay,
  TAZKARTI_EXCHANGE,
} from "../src/index.ts";

const AMQP_URL = process.env.AMQP_URL ?? "amqp://localhost:5672";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate";

const log = pino({ level: process.env.TEST_LOG ?? "silent" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uid = () => randomUUID().slice(0, 12);
const secrets = { roomSecret: randomBytes(32), hashPepper: randomBytes(32) };

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(50);
  }
}

let pool: pg.Pool;
let redisPool: RedisPool;
let broker: Broker;
let conn: ChannelModel;
let pub: Channel;
let consumer: Consumer;
const metrics = new Metrics();
const queue = `flowgate.event-bridge.test-${uid()}`;
const extraQueues: string[] = [];
const rooms: string[] = [];
const inboxIds: string[] = [];
const tag = uid();

async function seedRoom(o: { eventId?: string } = {}): Promise<string> {
  const rid = `eb-${uid()}`;
  await pool.query(
    `INSERT INTO tenant (id, name) VALUES ('t-eb', 'event-bridge tests') ON CONFLICT DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO room (id, tenant_id, display_name_en, display_name_ar, status, outflow_per_min, created_by, tazkarti_event_id)
     VALUES ($1,'t-eb','T','ت','published',600,'test',$2)`,
    [rid, o.eventId ?? null],
  );
  await createRoom(redisPool.get(), rid, { phase: "pre" });
  rooms.push(rid);
  return rid;
}

async function seedItem(rid: string, qid: string, status: "waiting" | "redeemed"): Promise<void> {
  const redis = redisPool.get();
  const r = await enqueue(redis, {
    rid,
    qid,
    kRand: String(Math.floor(Math.random() * 2 ** 40)),
    tgt: "https://tazkarti.example/buy",
    itemTtlMs: 60_000,
  });
  if (!r.ok) throw new Error(`enqueue failed: ${r.code}`);
  if (status === "redeemed") {
    await redis.hset(itemKey(rid, qid), "status", "redeemed");
    await redis.zadd(roomKeys(rid).active, Date.now(), qid);
  }
}

function publish(routingKey: string, envelope: Record<string, unknown>): string {
  const id = `ev-${uid()}`;
  inboxIds.push(id);
  const msg = { id, type: routingKey, at: new Date().toISOString(), ...envelope };
  pub.publish(TAZKARTI_EXCHANGE, routingKey, Buffer.from(JSON.stringify(msg)), {
    persistent: true,
  });
  inboxIds[inboxIds.length - 1] = msg.id as string;
  return msg.id as string;
}

async function tempQueue(bindings: [string, string][]): Promise<string> {
  const q = `flowgate.test.${uid()}`;
  extraQueues.push(q);
  await pub.assertQueue(q, { exclusive: true, autoDelete: true });
  for (const [ex, key] of bindings) await pub.bindQueue(q, ex, key);
  return q;
}

async function nextMessage(q: string, pred: (body: string) => boolean = () => true) {
  return waitFor(async () => {
    for (;;) {
      const m = await pub.get(q, { noAck: true });
      if (!m) return null;
      if (pred(m.content.toString())) return m;
    }
  });
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL, max: 12 });
  redisPool = new RedisPool(
    new Map([["default", { name: "default", endpoint: { url: REDIS_URL } }]]),
    {
      onConnect: registerScripts,
    },
  );
  broker = new Broker(AMQP_URL, log);
  conn = await amqp.connect(AMQP_URL);
  pub = await conn.createChannel();
  await pub.assertExchange(TAZKARTI_EXCHANGE, "topic", { durable: true });
  await pub.assertExchange(FLOWGATE_EXCHANGE, "topic", { durable: true });
  const processor = new EventProcessor({ pool, redisPool, secrets });
  consumer = new Consumer(broker, processor, metrics, log, {
    queue,
    prefetch: 50,
    concurrency: 8,
    retryDelayMs: 50,
  });
  await consumer.start();
});

afterAll(async () => {
  await consumer.stop();
  const ch = await conn.createChannel();
  await ch.deleteQueue(queue).catch(() => undefined);
  for (const q of extraQueues) await ch.deleteQueue(q).catch(() => undefined);
  await ch.close().catch(() => undefined);
  await pub.close().catch(() => undefined);
  await conn.close();
  await broker.close();
  for (const rid of rooms) {
    await deleteRoom(redisPool.get(), rid);
    await pool.query("DELETE FROM audit_log WHERE entity = 'room' AND entity_id = $1", [rid]);
    await pool.query("DELETE FROM room WHERE id = $1", [rid]);
  }
  await pool.query("DELETE FROM event_inbox WHERE id = ANY($1)", [inboxIds]);
  await pool.query("DELETE FROM backend_health WHERE backend LIKE $1", [`${tag}%`]);
  await pool.query("DELETE FROM event_outbox WHERE routing_key LIKE $1", [`flowgate.test.${tag}%`]);
  await redisPool.quit();
  await pool.end();
});

describe("tazkarti.order.completed", () => {
  it("completes a redeemed item (qid derived from userId) and frees its active slot", async () => {
    const rid = await seedRoom({ eventId: `evt-${uid()}` });
    const userId = `user-${uid()}`;
    const qid = deterministicQid(secrets.roomSecret, rid, hashIdentity(secrets.hashPepper, userId));
    await seedItem(rid, qid, "redeemed");
    publish("tazkarti.order.completed", { data: { roomId: rid, userId, orderId: "o-1" } });
    const redis = redisPool.get();
    await waitFor(async () => (await redis.hget(itemKey(rid, qid), "status")) === "completed");
    expect(await redis.zscore(roomKeys(rid).active, qid)).toBeNull();
    // Review H11: the completion is recorded as an outcome row.
    const rows = await waitFor(async () => {
      const r = await pool.query(
        "SELECT status FROM queue_item_outcome WHERE room_id=$1 AND qid=$2",
        [rid, qid],
      );
      return r.rows.length ? r.rows : null;
    });
    expect(rows).toEqual([{ status: "completed" }]);
    await pool.query("DELETE FROM queue_item_outcome WHERE room_id=$1", [rid]);
  });

  it("resolves the room by eventId and uses flowgateQid; cancels a waiting item", async () => {
    const eventId = `evt-${uid()}`;
    const rid = await seedRoom({ eventId });
    const qid = `${uid()}${uid()}`.slice(0, 22);
    await seedItem(rid, qid, "waiting");
    publish("tazkarti.order.completed", { data: { eventId, flowgateQid: qid, orderId: "o-2" } });
    const redis = redisPool.get();
    await waitFor(async () => (await redis.hget(itemKey(rid, qid), "status")) === "cancelled");
    expect(await redis.zscore(roomKeys(rid).cohort, qid)).toBeNull();
    const rows = await waitFor(async () => {
      const r = await pool.query(
        "SELECT status FROM queue_item_outcome WHERE room_id=$1 AND qid=$2",
        [rid, qid],
      );
      return r.rows.length ? r.rows : null;
    });
    expect(rows).toEqual([{ status: "cancelled" }]);
    await pool.query("DELETE FROM queue_item_outcome WHERE room_id=$1", [rid]);
  });

  it("skips unknown rooms and dedupes redelivered ids", async () => {
    const before = await pool.query("SELECT count(*)::int AS n FROM event_inbox");
    const id = publish("tazkarti.order.completed", {
      data: { roomId: `nope-${uid()}`, userId: "u", orderId: "o-3" },
    });
    await waitFor(
      async () => (await pool.query("SELECT 1 FROM event_inbox WHERE id=$1", [id])).rowCount,
    );
    // same envelope id again → duplicate, no second inbox row
    const dup = JSON.stringify({
      id,
      type: "tazkarti.order.completed",
      at: new Date().toISOString(),
      data: { roomId: `nope-${uid()}`, userId: "u", orderId: "o-3" },
    });
    pub.publish(TAZKARTI_EXCHANGE, "tazkarti.order.completed", Buffer.from(dup));
    await sleep(300);
    const after = await pool.query("SELECT count(*)::int AS n FROM event_inbox");
    expect(after.rows[0].n).toBeGreaterThanOrEqual(before.rows[0].n + 1);
    expect((await pool.query("SELECT 1 FROM event_inbox WHERE id=$1", [id])).rowCount).toBe(1);
    expect(metrics.render()).toMatch(/result="duplicate"/);
  });
});

describe("tazkarti.event.soldout", () => {
  it("queues a post command and writes an audit row for every published room of the event", async () => {
    const eventId = `evt-${uid()}`;
    const a = await seedRoom({ eventId });
    const b = await seedRoom({ eventId });
    const other = await seedRoom({ eventId: `evt-${uid()}` });
    await pool.query("UPDATE room SET status='draft' WHERE id=$1", [b]);
    publish("tazkarti.event.soldout", { data: { eventId } });
    const redis = redisPool.get();
    const raw = await waitFor(async () => (await redis.lrange(roomKeys(a).cmds, 0, -1))[0]);
    expect(JSON.parse(raw)).toMatchObject({ cmd: "post", by: "event-bridge", reason: "sold out" });
    expect(typeof JSON.parse(raw).at).toBe("number");
    const audit = await pool.query(
      "SELECT actor, action, after FROM audit_log WHERE entity='room' AND entity_id=$1",
      [a],
    );
    expect(audit.rows[0]).toMatchObject({ actor: "event-bridge", action: "room.command" });
    await sleep(200);
    expect(await redis.llen(roomKeys(b).cmds)).toBe(0); // not published
    expect(await redis.llen(roomKeys(other).cmds)).toBe(0); // other event
  });
});

describe("tazkarti.checkout.health", () => {
  it("upserts backend_health, keeping the newest sample", async () => {
    const backend = `${tag}-checkout`;
    const mk = (at: string, p95Ms: number) =>
      publish("tazkarti.checkout.health", {
        at,
        data: { backend, p95Ms, errorRate: 0.02, windowSec: 15 },
      });
    mk("2026-12-20T10:00:10Z", 500);
    await waitFor(
      async () =>
        (await pool.query("SELECT 1 FROM backend_health WHERE backend=$1", [backend])).rowCount,
    );
    mk("2026-12-20T10:00:00Z", 9999); // older → ignored
    mk("2026-12-20T10:00:20Z", 700);
    await waitFor(
      async () =>
        (await pool.query("SELECT p95_ms FROM backend_health WHERE backend=$1", [backend])).rows[0]
          ?.p95_ms === 700,
    );
    const row = (await pool.query("SELECT * FROM backend_health WHERE backend=$1", [backend]))
      .rows[0];
    expect(row).toMatchObject({ p95_ms: 700, error_rate: 0.02, window_sec: 15 });
  });
});

describe("malformed messages", () => {
  it("are dead-lettered to flowgate.dlx without retry", async () => {
    const q = await tempQueue([[DLX_EXCHANGE, "#"]]);
    const marker = `bad-${uid()}`;
    pub.publish(
      TAZKARTI_EXCHANGE,
      "tazkarti.order.completed",
      Buffer.from(JSON.stringify({ id: marker, type: "tazkarti.order.completed", data: {} })),
    );
    const m = await nextMessage(q, (b) => b.includes(marker));
    expect(m.properties.headers?.["x-first-death-reason"]).toBe("rejected");
    expect((await pool.query("SELECT 1 FROM event_inbox WHERE id=$1", [marker])).rowCount).toBe(0);
  });
});

describe("transient failures", () => {
  it("are retried, rolled back (no inbox row) and dead-lettered after the delivery limit", async () => {
    const eventId = `evt-${uid()}`;
    const rid = await seedRoom({ eventId });
    await pool.query("UPDATE room SET redis_instance='ghost' WHERE id=$1", [rid]); // unknown instance
    const q = await tempQueue([[DLX_EXCHANGE, "tazkarti.event.soldout"]]);
    const id = publish("tazkarti.event.soldout", { data: { eventId } });
    const m = await nextMessage(q, (b) => b.includes(id));
    expect(m.properties.headers?.["x-first-death-reason"]).toBe("rejected");
    expect(metrics.render()).toMatch(/result="dead"/);
    expect((await pool.query("SELECT 1 FROM event_inbox WHERE id=$1", [id])).rowCount).toBe(0);
  });
});

describe("outbox relay", () => {
  const relayFor = () =>
    new OutboxRelay(pool, broker, new Metrics(), log, { pollMs: 50, batch: 7 });

  it("publishes pending rows to exchange flowgate (persistent) and sets sent_at", async () => {
    const key = `flowgate.test.${tag}.single`;
    const q = await tempQueue([[FLOWGATE_EXCHANGE, key]]);
    const id = randomUUID();
    const payload = { id, type: key, at: new Date().toISOString(), data: { n: 1 } };
    await pool.query("INSERT INTO event_outbox (id, routing_key, payload) VALUES ($1,$2,$3)", [
      id,
      key,
      payload,
    ]);
    const relay = relayFor();
    relay.start();
    try {
      const m = await nextMessage(q);
      expect(JSON.parse(m.content.toString())).toEqual(payload);
      expect(m.properties.deliveryMode).toBe(2);
      expect(m.fields.routingKey).toBe(key);
      await waitFor(
        async () =>
          (await pool.query("SELECT sent_at FROM event_outbox WHERE id=$1", [id])).rows[0]?.sent_at,
      );
    } finally {
      await relay.stop();
    }
  });

  it("two replicas publish every row exactly once", async () => {
    const key = `flowgate.test.${tag}.multi`;
    const q = await tempQueue([[FLOWGATE_EXCHANGE, key]]);
    const ids = Array.from({ length: 40 }, () => randomUUID());
    for (const id of ids)
      await pool.query("INSERT INTO event_outbox (id, routing_key, payload) VALUES ($1,$2,$3)", [
        id,
        key,
        { id, type: key, at: new Date().toISOString(), data: {} },
      ]);
    const relays = [relayFor(), relayFor()];
    for (const r of relays) r.start();
    const seen: string[] = [];
    try {
      await waitFor(async () => {
        for (;;) {
          const m = await pub.get(q, { noAck: true });
          if (!m) break;
          seen.push(JSON.parse(m.content.toString()).id);
        }
        return seen.length >= ids.length;
      });
      await sleep(300);
      for (;;) {
        const m = await pub.get(q, { noAck: true });
        if (!m) break;
        seen.push(JSON.parse(m.content.toString()).id);
      }
    } finally {
      await Promise.all(relays.map((r) => r.stop()));
    }
    expect(seen.length).toBe(ids.length);
    expect(new Set(seen)).toEqual(new Set(ids));
    const pending = await pool.query(
      "SELECT count(*)::int AS n FROM event_outbox WHERE id = ANY($1::uuid[]) AND sent_at IS NULL",
      [ids],
    );
    expect(pending.rows[0].n).toBe(0);
  });

  it("keeps rows pending and recovers when the broker is unreachable", async () => {
    const key = `flowgate.test.${tag}.down`;
    const q = await tempQueue([[FLOWGATE_EXCHANGE, key]]);
    const id = randomUUID();
    await pool.query("INSERT INTO event_outbox (id, routing_key, payload) VALUES ($1,$2,$3)", [
      id,
      key,
      { id, type: key, at: new Date().toISOString(), data: {} },
    ]);
    const m = new Metrics();
    const dead = new Broker("amqp://localhost:1", log);
    const relay = new OutboxRelay(pool, dead, m, log, { pollMs: 50, batch: 7 });
    relay.start();
    await waitFor(async () => m.outboxErrors >= 1);
    await relay.stop();
    const row = (await pool.query("SELECT sent_at FROM event_outbox WHERE id=$1", [id])).rows[0];
    expect(row.sent_at).toBeNull();
    const ok = relayFor();
    ok.start();
    try {
      await nextMessage(q);
    } finally {
      await ok.stop();
    }
  });
});
