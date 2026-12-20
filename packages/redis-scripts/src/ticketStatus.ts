import type { ItemStatus } from "@flowgate/protocol";
import type { Redis } from "ioredis";
import { itemKey, roomKeys } from "./keys.ts";
import { parseReply, runScript } from "./scripts.ts";

export interface TicketStatusParams {
  rid: string;
  qid: string;
  /** queueNumberValiditySec × 1000. */
  validityMs: number;
}

export type TicketStatusResult =
  | {
      ok: true;
      status: ItemStatus;
      k: number;
      /** Null before T0 for cohort tickets. */
      ahead: number | null;
      eligible: boolean;
      /** Epoch ms (Redis TIME); null when not eligible or while paused. */
      eligibleUntil: number | null;
      /** Redis TIME in epoch ms. */
      now: number;
    }
  | {
      ok: false;
      code: "INVALID_TICKET" | "ROOM_NOT_FOUND" | "INTERNAL";
      fields: Record<string, string>;
    };

const orNull = (s: string | undefined): number | null =>
  s === undefined || s === "" ? null : Number(s);

/** One EVALSHA: exact rank + eligibility window for a ticket. */
export async function ticketStatus(
  redis: Redis,
  p: TicketStatusParams,
): Promise<TicketStatusResult> {
  const k = roomKeys(p.rid);
  const raw = await runScript(redis, "ticket-status", [
    k.state,
    itemKey(p.rid, p.qid),
    k.cohort,
    k.seq,
    k.thetalog,
    p.qid,
    p.validityMs,
  ]);
  const r = parseReply(raw);
  const f = r.fields;
  if (r.status === "OK") {
    return {
      ok: true,
      status: f.status as ItemStatus,
      k: Number(f.k),
      ahead: orNull(f.ahead),
      eligible: f.eligible === "1",
      eligibleUntil: orNull(f.eligibleUntil),
      now: Number(f.now),
    };
  }
  const code =
    r.status === "INVALID_TICKET" || r.status === "ROOM_NOT_FOUND" ? r.status : "INTERNAL";
  return { ok: false, code, fields: f };
}
