import type {
  CheckoutHealthEvent,
  ConsumedEvent,
  EventSoldOutEvent,
  OrderCompletedEvent,
} from "@flowgate/protocol";
import { QID_PATTERN } from "@flowgate/protocol";

export const ROUTING_KEYS = [
  "tazkarti.order.completed",
  "tazkarti.checkout.health",
  "tazkarti.event.soldout",
] as const;

export type ParseResult = { ok: true; event: ConsumedEvent } | { ok: false; reason: string };

const bad = (reason: string): ParseResult => ({ ok: false, reason });
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 256): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;
const optStr = (v: unknown, max = 256): boolean => v === undefined || str(v, max);
const ROOM_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;
const QID = QID_PATTERN;

function parseOrderCompleted(id: string, at: string, d: Record<string, unknown>): ParseResult {
  if (!str(d.orderId)) return bad("data.orderId required");
  if (!optStr(d.roomId) || (d.roomId !== undefined && !ROOM_ID.test(d.roomId as string)))
    return bad("data.roomId invalid");
  if (!optStr(d.eventId)) return bad("data.eventId invalid");
  if (d.roomId === undefined && d.eventId === undefined)
    return bad("data.roomId or data.eventId required");
  if (d.flowgateQid !== undefined && !(str(d.flowgateQid) && QID.test(d.flowgateQid)))
    return bad("data.flowgateQid invalid");
  if (!optStr(d.userId)) return bad("data.userId invalid");
  if (d.flowgateQid === undefined && d.userId === undefined)
    return bad("data.flowgateQid or data.userId required");
  const data: OrderCompletedEvent["data"] = { orderId: d.orderId };
  if (d.roomId !== undefined) data.roomId = d.roomId as string;
  if (d.eventId !== undefined) data.eventId = d.eventId as string;
  if (d.flowgateQid !== undefined) data.flowgateQid = d.flowgateQid as string;
  if (d.userId !== undefined) data.userId = d.userId as string;
  return { ok: true, event: { id, at, type: "tazkarti.order.completed", data } };
}

function parseHealth(id: string, at: string, d: Record<string, unknown>): ParseResult {
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!str(d.backend, 128)) return bad("data.backend required");
  if (!num(d.p95Ms) || d.p95Ms < 0 || d.p95Ms > 2_000_000_000) return bad("data.p95Ms invalid");
  if (!num(d.errorRate) || d.errorRate < 0 || d.errorRate > 1) return bad("data.errorRate invalid");
  if (
    !num(d.windowSec) ||
    !Number.isInteger(d.windowSec) ||
    d.windowSec < 1 ||
    d.windowSec > 86_400
  )
    return bad("data.windowSec invalid");
  const data: CheckoutHealthEvent["data"] = {
    backend: d.backend,
    p95Ms: d.p95Ms,
    errorRate: d.errorRate,
    windowSec: d.windowSec,
  };
  return { ok: true, event: { id, at, type: "tazkarti.checkout.health", data } };
}

function parseSoldOut(id: string, at: string, d: Record<string, unknown>): ParseResult {
  if (!str(d.eventId)) return bad("data.eventId required");
  const data: EventSoldOutEvent["data"] = { eventId: d.eventId };
  return { ok: true, event: { id, at, type: "tazkarti.event.soldout", data } };
}

/**
 * Validates one consumed message: JSON envelope (`id`, `type`, `at`, `data`), `type` equal to the
 * routing key it arrived under, and the per-type data shape. Never throws.
 */
export function parseEvent(routingKey: string, body: Buffer): ParseResult {
  if (!(ROUTING_KEYS as readonly string[]).includes(routingKey))
    return bad(`unexpected routing key ${routingKey}`);
  let v: unknown;
  try {
    v = JSON.parse(body.toString("utf8"));
  } catch {
    return bad("body is not JSON");
  }
  if (!isObj(v)) return bad("envelope must be an object");
  if (!str(v.id, 128)) return bad("id required");
  if (v.type !== routingKey) return bad("type does not match routing key");
  if (typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) return bad("at must be ISO-8601");
  if (!isObj(v.data)) return bad("data must be an object");
  switch (routingKey) {
    case "tazkarti.order.completed":
      return parseOrderCompleted(v.id, v.at, v.data);
    case "tazkarti.checkout.health":
      return parseHealth(v.id, v.at, v.data);
    default:
      return parseSoldOut(v.id, v.at, v.data);
  }
}
