import type { Redis } from "ioredis";
import { roomKeys } from "./keys.ts";
import { parseReply, runScript } from "./scripts.ts";

export interface PublishStateParams {
  rid: string;
  controllerId: string;
  epoch: number;
  /** Compact JWS of the signed RoomStateDoc. */
  jws: string;
  /** About 10 x tick: a dead controller's state expires and the Front API fails closed. */
  ttlMs: number;
}
export type PublishStateResult = { ok: true } | { ok: false; code: "FENCED" };

/** Fenced write of the signed room state (SET statejws jws PX ttl) — wave 2. */
export async function publishState(
  redis: Redis,
  p: PublishStateParams,
): Promise<PublishStateResult> {
  const k = roomKeys(p.rid);
  const r = parseReply(
    await runScript(redis, "publish-state", [
      k.lease,
      k.stateJws,
      p.controllerId,
      p.epoch,
      p.jws,
      p.ttlMs,
    ]),
  );
  return r.status === "OK" ? { ok: true } : { ok: false, code: "FENCED" };
}
