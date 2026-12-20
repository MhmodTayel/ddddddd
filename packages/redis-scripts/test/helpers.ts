import { randomBytes, randomUUID } from "node:crypto";
import type { RoomPhase } from "@flowgate/protocol";
import { Redis } from "ioredis";
import {
  acquireLease,
  createRoom,
  deleteRoom,
  enqueue,
  type PhaseCmd,
  registerScripts,
  tick,
} from "../src/index.ts";

export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export function connect(): Redis {
  const r = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });
  registerScripts(r);
  return r;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const newRid = () => `t-${randomUUID().slice(0, 12)}`;
export const newQid = () => randomBytes(16).toString("base64url");
export const kRand = () =>
  String(Number(randomBytes(6).readUIntBE(0, 6)) * 16 + Math.floor(Math.random() * 16));

export interface Ctx {
  redis: Redis;
  rid: string;
  epoch: number;
  cid: string;
}

/** Creates a room, takes the controller lease, returns helpers. */
export async function setupRoom(
  redis: Redis,
  phase: RoomPhase = "pre",
  bucket = { tokens: 100, cap: 100, ratePerMs: 0.01 },
): Promise<Ctx> {
  const rid = newRid();
  await createRoom(redis, rid, { phase, bucket });
  const ctx = { redis, rid, epoch: 1, cid: "ctl-1" };
  const l = await acquireLease(redis, { rid, controllerId: ctx.cid, epoch: 1, ttlMs: 60_000 });
  if (!l.ok) throw new Error("lease failed");
  return ctx;
}

export async function doTick(
  c: Ctx,
  o: { advanceN?: number; refill?: number; cap?: number; cmd?: PhaseCmd; maxLog?: number } = {},
) {
  return tick(c.redis, {
    rid: c.rid,
    controllerId: c.cid,
    epoch: c.epoch,
    advanceN: o.advanceN ?? 0,
    refillTokens: o.refill ?? 0,
    bucketCap: o.cap ?? 100,
    ratePerMs: 0.01,
    phaseCmd: o.cmd ?? "",
    maxLogEntries: o.maxLog ?? 100,
  });
}

export async function enq(c: Ctx, qid = newQid(), extra: { idh?: string } = {}) {
  const r = await enqueue(c.redis, {
    rid: c.rid,
    qid,
    kRand: kRand(),
    tgt: "https://tazkarti.example/buy",
    itemTtlMs: 60_000,
    ...extra,
  });
  return { qid, r };
}

export { deleteRoom };
