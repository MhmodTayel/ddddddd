import { writeAudit } from "@flowgate/db";
import type {
  CheckoutHealthEvent,
  ConsumedEvent,
  EventSoldOutEvent,
  OrderCompletedEvent,
} from "@flowgate/protocol";
import { DEFAULT_INSTANCE, type RedisPool } from "@flowgate/redis-pool";
import { complete, roomKeys } from "@flowgate/redis-scripts";
import type pg from "pg";
import { type ParseResult, parseEvent } from "./messages.ts";
import type { ConsumeResult } from "./metrics.ts";
import { type QidSecrets, resolveQid } from "./qid.ts";

export interface ProcessorDeps {
  pool: pg.Pool;
  redisPool: RedisPool;
  secrets: QidSecrets;
}

export interface Processed {
  type: string;
  result: ConsumeResult;
  detail?: string;
}

interface RoomTarget {
  id: string;
  instance: string;
}

/**
 * Applies consumed events. Idempotency (at-least-once delivery): the `event_inbox` row is inserted first
 * in the same PostgreSQL transaction as the effects; a failure rolls it back, so the redelivery applies
 * the event again. Redis effects are idempotent by themselves (complete.lua; `post` is repeatable).
 */
export class EventProcessor {
  constructor(private readonly d: ProcessorDeps) {}

  /** Throws on a transient failure (the caller requeues); returns `invalid` for a malformed message. */
  async process(routingKey: string, body: Buffer): Promise<Processed> {
    const parsed: ParseResult = parseEvent(routingKey, body);
    if (!parsed.ok) return { type: routingKey, result: "invalid", detail: parsed.reason };
    const ev = parsed.event;
    const client = await this.d.pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        "INSERT INTO event_inbox (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        [ev.id, ev.type],
      );
      if (ins.rowCount === 0) {
        await client.query("COMMIT");
        return { type: ev.type, result: "duplicate" };
      }
      const result = await this.apply(client, ev);
      await client.query("COMMIT");
      return { type: ev.type, result };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  private apply(db: pg.PoolClient, ev: ConsumedEvent): Promise<ConsumeResult> {
    switch (ev.type) {
      case "tazkarti.order.completed":
        return this.orderCompleted(db, ev);
      case "tazkarti.checkout.health":
        return this.health(db, ev);
      case "tazkarti.event.soldout":
        return this.soldOut(db, ev);
    }
  }

  private async orderCompleted(db: pg.PoolClient, ev: OrderCompletedEvent): Promise<ConsumeResult> {
    const rooms = await publishedRooms(db, ev.data);
    if (rooms.length === 0) return "no_room";
    for (const room of rooms) {
      const qid = resolveQid(this.d.secrets, room.id, ev.data);
      if (!qid) continue;
      const r = await complete(this.d.redisPool.get(room.instance), { rid: room.id, qid });
      if (!r.ok) throw new Error(`complete.lua failed in ${room.id}: ${r.code}`);
      await recordOutcome(db, room.id, qid, r.was, ev.at);
    }
    return "ok";
  }

  private async health(db: pg.PoolClient, ev: CheckoutHealthEvent): Promise<ConsumeResult> {
    const h = ev.data;
    await db.query(
      `INSERT INTO backend_health (backend, p95_ms, error_rate, window_sec, at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (backend) DO UPDATE
         SET p95_ms = EXCLUDED.p95_ms, error_rate = EXCLUDED.error_rate,
             window_sec = EXCLUDED.window_sec, at = EXCLUDED.at
         WHERE backend_health.at < EXCLUDED.at`,
      [h.backend, Math.round(h.p95Ms), h.errorRate, h.windowSec, ev.at],
    );
    return "ok";
  }

  private async soldOut(db: pg.PoolClient, ev: EventSoldOutEvent): Promise<ConsumeResult> {
    const rooms = await publishedRooms(db, { eventId: ev.data.eventId });
    if (rooms.length === 0) return "no_room";
    for (const room of rooms) {
      const msg = { cmd: "post", by: "event-bridge", at: Date.now(), reason: "sold out" };
      await this.d.redisPool.get(room.instance).rpush(roomKeys(room.id).cmds, JSON.stringify(msg));
      await writeAudit(db, {
        actor: "event-bridge",
        action: "room.command",
        entity: "room",
        entityId: room.id,
        after: { ...msg, eventId: ev.data.eventId, eventMessageId: ev.id },
      });
    }
    return "ok";
  }
}

/** Published rooms a Tazkarti event refers to: by `roomId`, else by `eventId` (= tazkarti_event_id). */
async function publishedRooms(
  db: pg.PoolClient,
  d: { roomId?: string; eventId?: string },
): Promise<RoomTarget[]> {
  const { rows } = d.roomId
    ? await db.query<{ id: string; redis_instance: string | null }>(
        "SELECT id, redis_instance FROM room WHERE id = $1 AND status = 'published'",
        [d.roomId],
      )
    : await db.query<{ id: string; redis_instance: string | null }>(
        "SELECT id, redis_instance FROM room WHERE tazkarti_event_id = $1 AND status = 'published' ORDER BY id",
        [d.eventId],
      );
  return rows.map((r) => ({ id: r.id, instance: r.redis_instance || DEFAULT_INSTANCE }));
}

/**
 * Review H11: `order.completed` leaves a `queue_item_outcome` row (same PostgreSQL transaction as the
 * inbox row, idempotent by PRIMARY KEY (room_id, qid, status)). A waiting item that was cancelled by
 * complete.lua is a `cancelled` outcome; a redeemed, already completed or expired (`missing`) item is
 * `completed`. Items that were already cancelled or blocked change nothing.
 */
async function recordOutcome(
  db: pg.PoolClient,
  rid: string,
  qid: string,
  was: string,
  at: string,
): Promise<void> {
  const status =
    was === "waiting"
      ? "cancelled"
      : ["redeemed", "completed", "missing"].includes(was)
        ? "completed"
        : null;
  if (!status) return;
  const atMs = Date.parse(at);
  await db.query(
    `INSERT INTO queue_item_outcome (room_id, qid, status, redirects, at)
     VALUES ($1, $2, $3, 0, $4)
     ON CONFLICT DO NOTHING`,
    [rid, qid, status, new Date(Number.isFinite(atMs) ? atMs : Date.now()).toISOString()],
  );
}
