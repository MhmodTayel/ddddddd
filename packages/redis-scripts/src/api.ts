import {
  type ApiErrorCode,
  type EnqueuePhase,
  FIFO_BASE,
  type RoomPhase,
} from "@flowgate/protocol";
import type { Redis } from "ioredis";
import { itemKey, jtiKey, powKey, roomKeys } from "./keys.ts";
import { parseReply, runScript, type ScriptName } from "./scripts.ts";

/** Error codes that carry extra typed fields get their own union members; all others land here. */
export type PlainErrorCode = Exclude<
  ApiErrorCode | "FENCED",
  "ALREADY_IN_QUEUE" | "NOT_YET_ELIGIBLE" | "RATE_LIMITED"
>;
export type ScriptError = {
  ok: false;
  code: PlainErrorCode;
  fields: Record<string, string>;
};

async function call(redis: Redis, name: ScriptName, keys: string[], argv: (string | number)[]) {
  return parseReply(await runScript(redis, name, [...keys, ...argv]));
}

const fail = (r: { status: string; fields: Record<string, string> }): ScriptError => ({
  ok: false,
  code: r.status as PlainErrorCode,
  fields: r.fields,
});

/** Approximate MAXLEN of `flowgate:{R}:outcomes` (~100 B per entry ≈ 10 MB per room worst case; H11). */
export const OUTCOMES_MAXLEN = 100_000;

const num = (s: string | undefined) => Number(s ?? "0");

// ---------- enqueue ----------
export interface EnqueueParams {
  rid: string;
  qid: string;
  /** CSPRNG integer < 2^52 (decimal string, number or bigint). Used only in the pre phase. */
  kRand: string | number | bigint;
  tgt: string;
  idh?: string;
  iph?: string;
  itemTtlMs: number;
  /** PoW nonce + TTL; omit to disable the replay check. */
  pow?: { nonce: string; ttlMs: number };
  /**
   * Invite-only room: `mode` "set" (code/token hash) or "user" (userId list hash); `hash` is the invite
   * hash `ih`. Omit for public rooms. A missing hash with a mode returns INVITE_REQUIRED.
   */
  invite?: { mode: "set" | "user"; hash?: string };
  /** Tazkarti user id of a verified, opted-in visitor (stored on the item, indexed in `notify`). */
  notifyUid?: string;
}
export type EnqueueResult =
  | { ok: true; k: number; ph: EnqueuePhase; enqAt: number }
  | { ok: false; code: "ALREADY_IN_QUEUE"; k: number; ph: EnqueuePhase; enqAt: number }
  | ScriptError;

export async function enqueue(redis: Redis, p: EnqueueParams): Promise<EnqueueResult> {
  const keys = roomKeys(p.rid);
  const r = await call(
    redis,
    "enqueue",
    [
      keys.state,
      itemKey(p.rid, p.qid),
      keys.cohort,
      keys.seq,
      powKey(p.rid, p.pow?.nonce ?? "off"),
      keys.invites,
      keys.notify,
    ],
    [
      p.qid,
      String(p.kRand),
      p.tgt,
      p.idh ?? "",
      p.iph ?? "",
      p.itemTtlMs,
      p.pow ? 1 : 0,
      p.pow?.ttlMs ?? 0,
      p.invite?.hash ?? "",
      p.invite?.mode ?? "",
      p.notifyUid ?? "",
    ],
  );
  const f = r.fields;
  if (r.status === "OK") {
    return { ok: true, k: num(f.k), ph: f.ph as EnqueuePhase, enqAt: num(f.enqAt) };
  }
  if (r.status === "ALREADY_IN_QUEUE") {
    return {
      ok: false,
      code: "ALREADY_IN_QUEUE",
      k: num(f.k),
      ph: f.ph as EnqueuePhase,
      enqAt: num(f.enqAt),
    };
  }
  return fail(r);
}

// ---------- redeem ----------
export interface RedeemParams {
  rid: string;
  qid: string;
  /** "" / undefined when the ticket carries `ke` and the API has not decrypted it. */
  ticketK?: number | string;
  validityMs: number;
  maxRedirects: number;
  /**
   * Set (ms until the signed ticket expires) to rebuild a lost item from the verified ticket.
   * Only pass it after verifying the ticket's signature and expiry.
   */
  rebuildTtlMs?: number;
  /** Ticket target, stored on a rebuilt item. */
  tgt?: string;
  /** Ticket enqueue time (epoch ms; from the ticket's `iat`), stored as `enqAt` on a rebuilt item (#124). */
  enqAtMs?: number;
  /** Concurrency cap (fixed sessions only): max live sessions; `sessionMs` = fixed session length. */
  cap?: { max: number; sessionMs: number };
}
export type RedeemResult =
  | { ok: true; k: number; redirects: number; first: boolean }
  | { ok: false; code: "NOT_YET_ELIGIBLE"; theta?: number; fields: Record<string, string> }
  | { ok: false; code: "RATE_LIMITED"; retryAfterMs: number; fields: Record<string, string> }
  | ScriptError;

export async function redeem(redis: Redis, p: RedeemParams): Promise<RedeemResult> {
  const keys = roomKeys(p.rid);
  const r = await call(
    redis,
    "redeem",
    [
      keys.state,
      itemKey(p.rid, p.qid),
      keys.cohort,
      keys.thetalog,
      keys.bucket,
      keys.active,
      keys.outcomes,
    ],
    [
      p.qid,
      p.ticketK === undefined ? "" : String(p.ticketK),
      p.validityMs,
      p.maxRedirects,
      p.rebuildTtlMs === undefined ? "" : String(Math.max(1, Math.ceil(p.rebuildTtlMs))),
      p.tgt ?? "",
      p.cap ? String(p.cap.max) : "",
      p.cap ? String(p.cap.sessionMs) : "",
      p.enqAtMs === undefined ? "" : String(Math.floor(p.enqAtMs)),
      OUTCOMES_MAXLEN,
    ],
  );
  const f = r.fields;
  switch (r.status) {
    case "OK":
      return { ok: true, k: num(f.k), redirects: num(f.redirects), first: f.first === "1" };
    case "NOT_YET_ELIGIBLE":
      return {
        ok: false,
        code: "NOT_YET_ELIGIBLE",
        theta: f.theta === undefined ? undefined : num(f.theta),
        fields: f,
      };
    case "RATE_LIMITED":
      return { ok: false, code: "RATE_LIMITED", retryAfterMs: num(f.retryAfterMs), fields: f };
    default:
      return fail(r);
  }
}

// ---------- lease ----------
export type LeaseResult = { ok: true; acquired: boolean } | (ScriptError & { holder: string });

export async function acquireLease(
  redis: Redis,
  p: { rid: string; controllerId: string; epoch: number; ttlMs: number },
): Promise<LeaseResult> {
  const keys = roomKeys(p.rid);
  const r = await call(
    redis,
    "lease",
    [keys.lease, keys.state],
    [p.controllerId, p.epoch, p.ttlMs],
  );
  if (r.status === "OK") return { ok: true, acquired: r.fields.acquired === "1" };
  return { ...fail(r), holder: r.fields.holder ?? "" };
}

// ---------- tick ----------
export type PhaseCmd = "" | "pre" | "queue" | "pause" | "resume" | "post" | "dormant" | "idle";
export interface TickParams {
  rid: string;
  controllerId: string;
  epoch: number;
  advanceN: number;
  refillTokens: number;
  bucketCap: number;
  ratePerMs: number;
  phaseCmd?: PhaseCmd;
  maxLogEntries: number;
  /** Wave 2: schedule as epoch ms, compared with Redis TIME inside Lua. Omit/null = off. */
  autoPreAtMs?: number | null;
  autoT0AtMs?: number | null;
  autoEndAtMs?: number | null;
  /** Wave 6: effective AIMD outflow (per minute), persisted as the state field `dynOutflow`. Omit = unchanged. */
  dynOutflowPerMin?: number | null;
  /** Wave 7 (#126): the published `outflowPerMin` the AIMD start was derived from, state field `dynOutflowBase`. Omit = unchanged. */
  dynOutflowBase?: number | null;
}
export interface RoomStateSnapshot {
  phase: RoomPhase;
  theta: number;
  admittedCohort: number;
  admittedSeq: number;
  cohortN: number;
  redeemed: number;
  cancelled: number;
  epoch: number;
  t0At: number;
  lastResumeAt: number;
  pausedTotalMs: number;
  pausedAt: number;
  updatedAt: number;
  /** State version, incremented by every tick (RoomStateDoc.v). */
  sv: number;
  /** All raw hash fields. */
  raw: Record<string, string>;
}
export type TickResult =
  { ok: true; state: RoomStateSnapshot; tokens: number; seq: number } | ScriptError;

export function toSnapshot(f: Record<string, string>): RoomStateSnapshot {
  return {
    phase: f.phase as RoomPhase,
    theta: num(f.theta),
    admittedCohort: num(f.admittedCohort),
    admittedSeq: num(f.admittedSeq),
    cohortN: num(f.cohortN),
    redeemed: num(f.redeemed),
    cancelled: num(f.cancelled),
    epoch: num(f.epoch),
    t0At: num(f.t0At),
    lastResumeAt: num(f.lastResumeAt),
    pausedTotalMs: num(f.pausedTotalMs),
    pausedAt: num(f.pausedAt),
    updatedAt: num(f.updatedAt),
    sv: num(f.sv),
    raw: f,
  };
}

export async function tick(redis: Redis, p: TickParams): Promise<TickResult> {
  const k = roomKeys(p.rid);
  const r = await call(
    redis,
    "tick",
    [k.state, k.lease, k.thetalog, k.bucket, k.cohort, k.seq],
    [
      p.controllerId,
      p.epoch,
      p.advanceN,
      p.refillTokens,
      p.bucketCap,
      p.ratePerMs,
      p.phaseCmd ?? "",
      p.maxLogEntries,
      p.autoPreAtMs ?? "",
      p.autoT0AtMs ?? "",
      p.autoEndAtMs ?? "",
      p.dynOutflowPerMin == null ? "" : String(p.dynOutflowPerMin),
      p.dynOutflowBase == null ? "" : String(p.dynOutflowBase),
    ],
  );
  if (r.status !== "OK") return fail(r);
  return {
    ok: true,
    state: toSnapshot(r.fields),
    tokens: num(r.fields.tokens),
    seq: num(r.fields.seq),
  };
}

// ---------- consume / cancel / rank / restore ----------
export type ConsumeResult =
  { ok: true } | { ok: false; code: "ALREADY_USED"; fields: Record<string, string> };

export async function consume(
  redis: Redis,
  p: { rid: string; jti: string; ttlMs: number },
): Promise<ConsumeResult> {
  const r = await call(redis, "consume", [jtiKey(p.rid, p.jti)], [p.ttlMs]);
  return r.status === "OK" ? { ok: true } : { ok: false, code: "ALREADY_USED", fields: r.fields };
}

export type CancelReason = "cancelled" | "completed" | "blocked";
export type CancelResult = { ok: true; previous: string } | ScriptError;

export async function cancel(
  redis: Redis,
  p: { rid: string; qid: string; reason: CancelReason },
): Promise<CancelResult> {
  const k = roomKeys(p.rid);
  const r = await call(
    redis,
    "cancel",
    [k.state, itemKey(p.rid, p.qid), k.outcomes],
    [p.reason, p.qid, OUTCOMES_MAXLEN],
  );
  return r.status === "OK" ? { ok: true, previous: r.fields.previous ?? "" } : fail(r);
}

/** Previous item status, or "missing" when the item does not exist. */
export type CompleteResult = { ok: true; was: string } | ScriptError;

/**
 * order.completed (wave 6): frees the concurrency slot and notification opt-in; marks a redeemed
 * item `completed` (a waiting one `cancelled`). Idempotent.
 */
export async function complete(
  redis: Redis,
  p: { rid: string; qid: string },
): Promise<CompleteResult> {
  const k = roomKeys(p.rid);
  const r = await call(
    redis,
    "complete",
    [k.state, itemKey(p.rid, p.qid), k.active, k.cohort, k.notify],
    [p.qid],
  );
  return r.status === "OK" ? { ok: true, was: r.fields.was ?? "missing" } : fail(r);
}

export type RankResult = { ok: true; ahead: number } | ScriptError;

export async function rank(redis: Redis, p: { rid: string; qid: string }): Promise<RankResult> {
  const k = roomKeys(p.rid);
  const r = await call(redis, "rank", [k.state, itemKey(p.rid, p.qid), k.cohort, k.seq], []);
  return r.status === "OK" ? { ok: true, ahead: num(r.fields.ahead) } : fail(r);
}

export interface RestoreParams {
  rid: string;
  epoch: number;
  theta: number;
  seqHwm: number;
  margin: number;
  cohortN: number;
  admittedCohort: number;
  admittedSeq: number;
  /**
   * Phase to come back in when the checkpoint was taken before T0 (`idle`, `pre`, `dormant`):
   * nobody was admitted, so pausing would only skip the T0 cohort freeze and expose the reveal key
   * (review #94). Omitted or any live phase: the room comes back `paused`.
   */
  phase?: "idle" | "pre" | "dormant";
  /**
   * Review H5/H6: wall time (Redis clock, epoch ms) of the checkpoint. Floors the state version
   * (`sv ≥ checkpointAtMs`) and, in `restore` mode, adds the downtime (now − checkpointAtMs) to
   * `pausedTotalMs` so the outage burns nobody's validity window.
   */
  checkpointAtMs?: number;
  /**
   * `restore` (default): the room was wiped; rebuild it paused. `floor` (review H8): the room exists but
   * Redis is behind the checkpoint after a failover; raise seq/θ/counters/sv without touching the phase.
   */
  mode?: "restore" | "floor";
}
export type RestoreResult = { ok: true } | ScriptError;

export async function restore(redis: Redis, p: RestoreParams): Promise<RestoreResult> {
  const k = roomKeys(p.rid);
  const r = await call(
    redis,
    "restore",
    [k.state, k.seq, k.thetalog],
    [
      p.epoch,
      p.theta,
      p.seqHwm,
      p.margin,
      p.cohortN,
      p.admittedCohort,
      p.admittedSeq,
      p.phase ?? "",
      p.checkpointAtMs === undefined ? "" : String(Math.floor(p.checkpointAtMs)),
      p.mode ?? "restore",
    ],
  );
  return r.status === "OK" ? { ok: true } : fail(r);
}

// ---------- safety net (wave 5) ----------
export type TryPassResult =
  { ok: true; decision: "pass" | "queue"; phase: RoomPhase } | ScriptError;

/** Read-only phase check for `try-pass`: one round trip, counts nothing (inflow is counted in pod memory). */
export async function tryPass(redis: Redis, p: { rid: string }): Promise<TryPassResult> {
  const r = await call(redis, "try-pass", [roomKeys(p.rid).state], []);
  if (r.status !== "OK") return fail(r);
  return {
    ok: true,
    decision: r.fields.decision === "queue" ? "queue" : "pass",
    phase: r.fields.ph as RoomPhase,
  };
}

/** A pod flushes its per-second try-pass counter into `flowgate:{R}:inflow` (field `{podId}:{epochSec}`). */
export async function inflowFlush(
  redis: Redis,
  p: { rid: string; podId: string; count: number; hashTtlSec?: number },
): Promise<void> {
  await call(
    redis,
    "inflow-flush",
    [roomKeys(p.rid).inflow],
    [p.podId, p.count, p.hashTtlSec ?? 900],
  );
}

export interface SafetyNetParams {
  rid: string;
  controllerId: string;
  epoch: number;
  activatePerMin: number;
  deactivatePerMin: number;
  deactivateAfterMin: number;
  /** Inflow window in seconds (60 in production; tests may shrink it). */
  windowSec?: number;
  /** Length of one "minute" for deactivateAfterMin (60000; tests/e2e shrink it). */
  minuteMs?: number;
}
export type SafetyNetResult =
  | {
      ok: true;
      transition: "activated" | "deactivated" | "";
      inflow: number;
      /** Redis-time ms when the low-inflow streak began; 0 = no streak. */
      lowSince: number;
      phase: RoomPhase;
    }
  | ScriptError;

/** Controller only (fenced): sums inflow, applies the activate/deactivate hysteresis atomically. */
export async function safetyNetTick(redis: Redis, p: SafetyNetParams): Promise<SafetyNetResult> {
  const k = roomKeys(p.rid);
  const r = await call(
    redis,
    "safetynet",
    [k.state, k.lease, k.inflow, k.cohort, k.seq],
    [
      p.controllerId,
      p.epoch,
      p.activatePerMin,
      p.deactivatePerMin,
      p.deactivateAfterMin,
      p.windowSec ?? 60,
      p.minuteMs ?? 60_000,
    ],
  );
  if (r.status !== "OK") return fail(r);
  return {
    ok: true,
    transition: (r.fields.transition ?? "") as "activated" | "deactivated" | "",
    inflow: num(r.fields.inflow),
    lowSince: num(r.fields.lowSince),
    phase: r.fields.ph as RoomPhase,
  };
}

// ---------- helpers ----------
export interface CreateRoomInit {
  phase?: RoomPhase;
  bucket?: { tokens: number; cap: number; ratePerMs?: number };
}

/** Test/dev helper: writes the initial state hash and bucket. */
export async function createRoom(
  redis: Redis,
  rid: string,
  init: CreateRoomInit = {},
): Promise<void> {
  const k = roomKeys(rid);
  const b = init.bucket ?? { tokens: 0, cap: 0, ratePerMs: 0 };
  await redis
    .multi()
    .hset(k.state, {
      phase: init.phase ?? "idle",
      theta: "0",
      admittedCohort: "0",
      admittedSeq: "0",
      cohortN: "0",
      redeemed: "0",
      cancelled: "0",
      epoch: "0",
      t0At: "0",
      lastResumeAt: "0",
      pausedTotalMs: "0",
      updatedAt: "0",
    })
    .hset(k.bucket, {
      tokens: String(b.tokens),
      cap: String(b.cap),
      refilledAt: "0",
      ratePerMs: String(b.ratePerMs ?? 0),
    })
    .exec();
}

/** Test/dev helper: deletes every key of a room. */
export async function deleteRoom(redis: Redis, rid: string): Promise<void> {
  const pattern = `flowgate:{${rid}}:*`;
  let cursor = "0";
  do {
    const [next, found] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 1000);
    cursor = next;
    if (found.length > 0) await redis.del(...found);
  } while (cursor !== "0");
}

export { FIFO_BASE };

// ---------- notify-pop (wave 6; controller only) ----------
export interface NotifyPopped {
  qid: string;
  /** Tazkarti user id; "" when the item expired before the pop. */
  uid: string;
  k: number;
}

/** Pops opt-ins with `k ≤ horizon` (at most `max` ≤ 500) from the room's notify ZSET. */
export async function notifyPop(
  redis: Redis,
  p: { rid: string; horizon: number | string | bigint; max: number },
): Promise<NotifyPopped[]> {
  const k = roomKeys(p.rid);
  const raw = await runScript(redis, "notify-pop", [
    k.notify,
    k.state,
    typeof p.horizon === "number" ? p.horizon.toFixed(0) : String(p.horizon),
    Math.min(500, p.max),
  ]);
  const out: NotifyPopped[] = [];
  for (let i = 1; i + 2 < raw.length; i += 3) {
    out.push({ qid: raw[i] as string, uid: raw[i + 1] as string, k: Number(raw[i + 2]) });
  }
  return out;
}

/**
 * Review H14: compare-and-set push of a room config snapshot. Writes only when the stored version is
 * missing or lower than `version`. Returns whether it wrote (false = an equal or newer one is stored).
 */
export async function configPush(
  redis: Redis,
  p: { rid: string; version: number; json: string },
): Promise<boolean> {
  const raw = await runScript(redis, "config-push", [
    roomKeys(p.rid).config,
    String(p.version),
    p.json,
  ]);
  return raw[1] === "1";
}
