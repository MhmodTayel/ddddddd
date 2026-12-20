import type {
  RoomConfigSnapshot,
  RoomPhase,
  RoomPhaseChangedEvent,
  RoomStateDoc,
} from "@flowgate/protocol";
import { type Keyring, signState } from "@flowgate/protocol/node";
import {
  acquireLease,
  createRoom,
  drainOutcomes,
  type PhaseCmd,
  publishState,
  type RoomStateSnapshot,
  restore,
  roomKeys,
  safetyNetTick,
  tick,
} from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Logger } from "pino";
import { archiveRoomItems } from "./archive.ts";
import type { CheckpointStore } from "./checkpoint.ts";
import { computeTick, ewmaRate, FlowTracker } from "./computeTick.ts";
import { aimdStep, clampOutflow, type HealthCache, isStale } from "./dynamicOutflow.ts";
import { envelope, eventId, type OutboxWriter } from "./events.ts";
import type { Metrics } from "./metrics.ts";
import { type NotifyView, sweepNotify } from "./notify.ts";
import { ensureRevealKey, type KekRing, restoreConfigIfMissing } from "./roomSecrets.ts";
import { closeMinute, type MinuteGauges, minuteOf } from "./stats.ts";

export interface RunnerOptions {
  controllerId: string;
  /** Connection to the Valkey instance that hosts this room. */
  redis: Redis;
  /** Name of that instance (metrics label, logs). */
  instance: string;
  pool: pg.Pool;
  kek: KekRing;
  store: CheckpointStore;
  /** Shared `backend_health` reader (≤ 1 query per 5 s for all rooms). */
  health: HealthCache;
  /** Domain events (`event_outbox`). */
  outbox: OutboxWriter;
  /** `CONTROLLER_QUEUE_PAGE_URL`. */
  queuePageUrl: string;
  /** Time in `post` before the room's items are archived. */
  archiveAfterMs: number;
  /** Length of a stats "minute" (60000; only tests shrink it). */
  statsMinuteMs: number;
  metrics: Metrics;
  log: Logger;
  stateKeyring: Keyring;
  leaseTtlMs: number;
  waitReplicas: number;
  restoreSeqMargin: number;
  checkpointIntervalMs: number;
  /** Length of a safety-net "minute" (inflow window and `deactivateAfterMin` unit). */
  safetyNetMinuteMs: number;
  /** PostgreSQL `nextval('controller_epoch_seq')`. */
  nextEpoch: () => Promise<number>;
}

const OPERATOR_CMDS = new Set<string>(["pause", "resume", "post", "queue", "pre"]);

export interface OperatorCommand {
  cmd: PhaseCmd;
  by: string;
  at: number | string;
  /** The exact list entry, so a command that could not run (fencing) is pushed back unchanged (H7). */
  raw?: string;
}

/** Parses an operator command; returns null (caller logs and drops) for invalid input. */
export function parseCommand(raw: string): OperatorCommand | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.cmd !== "string" || !OPERATOR_CMDS.has(o.cmd)) return null;
  return {
    cmd: o.cmd as PhaseCmd,
    by: typeof o.by === "string" ? o.by : "unknown",
    at: typeof o.at === "number" || typeof o.at === "string" ? o.at : 0,
    raw,
  };
}

const isoToMs = (iso: string | null): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

export function parseRoomConfig(rid: string, raw: string | null): RoomConfigSnapshot | null {
  if (!raw) return null;
  const c = JSON.parse(raw) as RoomConfigSnapshot;
  if (c.v !== 1 || c.rid !== rid) throw new Error("config snapshot version/rid mismatch");
  if (!(c.tickMs > 0) || !(c.outflowPerMin > 0)) throw new Error("config snapshot has bad rates");
  return c;
}

interface PrevTick {
  updatedAt: number;
  phase: RoomPhase;
  admittedTotal: number;
  redeemed: number;
  theta: number;
}

const sleepAbortable = (ms: number, hold: { wake?: () => void }) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      hold.wake = undefined;
      resolve();
    }
    hold.wake = done;
  });

/** One logical writer for one room: lease loop + tick loop. */
export class RoomRunner {
  private config: RoomConfigSnapshot | null = null;
  private epoch: number | null = null;
  private ready = false;
  private term = 0;
  private looping = false;
  private stopped = false;
  private leaseTimer: NodeJS.Timeout | null = null;
  private leaseBusy = false;
  private readonly hold: { wake?: () => void } = {};

  private revealKey: string | null = null;
  private pendingCmd: OperatorCommand | null = null;
  private prev: PrevTick | null = null;
  private accAdvanceDtMs = 0;
  private accRefillDtMs = 0;
  private carry = 0;
  private observedPerMin = 0;
  private effectivePerMin = 0;
  private readonly tracker = new FlowTracker();
  private lastCheckpointAt = 0;
  private checkpointInFlight = false;
  private lastTickPhase: RoomPhase | null = null;
  private endMarked = false;

  // wave 6: dynamic outflow (AIMD)
  private dynOutflow: number | null = null;
  private lastAimdAt: number | null = null;
  // wave 6: domain events / notifications / stats / archive
  /** Last phase written to the outbox by this leader; undefined = read it from the state hash first. */
  private lastEmittedPhase: RoomPhase | null | undefined = undefined;
  private createdThisSetup = false;
  private tazkartiId: { v: string | null; at: number } | null = null;
  private lastNotifyAt = 0;
  private notifyBusy = false;
  private statsMinute: number | null = null;
  private minuteGauges: MinuteGauges | null = null;
  private statsJobs: { minuteMs: number; gauges: MinuteGauges; seq: number }[] = [];
  private statsBusy = false;
  private outcomesBusy = false;
  private archived = false;
  private archiving = false;
  private postAt: number | null = null;
  private postAtLookup = false;

  constructor(
    readonly rid: string,
    private readonly o: RunnerOptions,
  ) {}

  get leading(): boolean {
    return this.epoch !== null;
  }
  get currentEpoch(): number | null {
    return this.epoch;
  }
  get phase(): RoomPhase | null {
    return this.lastTickPhase;
  }

  start(): void {
    void this.reloadConfig();
    const step = () => {
      if (this.stopped) return;
      void this.leaseStep().finally(() => {
        if (!this.stopped) this.leaseTimer = setTimeout(step, Math.max(50, this.o.leaseTtlMs / 3));
      });
    };
    step();
  }

  /** Stops loops; the lease is left to expire (SIGTERM semantics). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.leaseTimer) clearTimeout(this.leaseTimer);
    this.term++;
    this.hold.wake?.();
    while (this.looping || this.leaseBusy) await new Promise((r) => setTimeout(r, 10));
    await this.o.outbox.flush().catch(() => undefined);
    this.o.metrics.removeRoom(this.rid);
  }

  async reloadConfig(): Promise<void> {
    try {
      const raw = await this.o.redis.get(roomKeys(this.rid).config);
      const c = parseRoomConfig(this.rid, raw);
      if (c) {
        this.applyConfig(c);
        this.tracker.setValidityMs(c.queueNumberValiditySec * 1000);
      }
    } catch (err) {
      this.o.log.warn({ rid: this.rid, err }, "room config unreadable; keeping the previous one");
    }
  }

  /**
   * Installs a new config snapshot. With dynamic outflow, a newly published `outflowPerMin` (operator
   * `PUT /outflow`) is clamped into [min, max] and becomes the new AIMD starting point; a changed range
   * only clamps the current value.
   */
  private applyConfig(c: RoomConfigSnapshot): void {
    const prev = this.config;
    this.config = c;
    const d = c.dynamicOutflow;
    if (!d) {
      this.dynOutflow = null;
      this.lastAimdAt = null;
      return;
    }
    if (prev && prev.outflowPerMin !== c.outflowPerMin) {
      this.dynOutflow = clampOutflow(c.outflowPerMin, d);
      this.lastAimdAt = null;
    } else if (this.dynOutflow !== null) {
      this.dynOutflow = clampOutflow(this.dynOutflow, d);
    }
  }

  /** The outflow (per minute) the tick, the bucket, `/state` and the metrics use right now. */
  private outflowNow(cfg: RoomConfigSnapshot): number {
    const d = cfg.dynamicOutflow;
    if (!d) return cfg.outflowPerMin;
    return this.dynOutflow ?? clampOutflow(cfg.outflowPerMin, d);
  }

  /** One AIMD step every `stepSec` of Redis time while the queue runs; stale health holds. */
  private aimdMaybeStep(cfg: RoomConfigSnapshot, s: RoomStateSnapshot): void {
    const d = cfg.dynamicOutflow;
    if (!d) return;
    const cur = this.outflowNow(cfg);
    this.dynOutflow = cur;
    const health = this.o.health.peek(d.backend);
    const stale = isStale(d, health);
    this.o.metrics.updateRoom(this.rid, {
      dynamicOutflowPerMin: cur,
      dynamicOutflowStale: stale ? 1 : 0,
    });
    if (s.phase !== "queue") {
      this.lastAimdAt = null; // paused/pre: the next step is a full stepSec after resuming
      return;
    }
    if (this.lastAimdAt === null) {
      this.lastAimdAt = s.updatedAt;
      return;
    }
    if (s.updatedAt - this.lastAimdAt < d.stepSec * 1000) return;
    this.lastAimdAt = s.updatedAt;
    const r = aimdStep(cur, d, health);
    this.dynOutflow = r.value;
    if (r.action !== "stale" && r.action !== "hold") {
      this.o.log.info(
        { rid: this.rid, action: r.action, from: cur, to: r.value, p95: health?.p95Ms },
        "dynamic outflow adjusted",
      );
    }
    this.o.metrics.updateRoom(this.rid, { dynamicOutflowPerMin: r.value });
  }

  // ---------- lease ----------
  private loseLeadership(why: string): void {
    if (this.epoch === null) return;
    this.o.log.warn({ rid: this.rid, epoch: this.epoch, why }, "leadership lost");
    this.epoch = null;
    this.ready = false;
    this.term++;
    this.hold.wake?.();
    this.o.metrics.updateRoom(this.rid, { leading: false });
  }

  private async leaseStep(): Promise<void> {
    if (this.leaseBusy) return;
    this.leaseBusy = true;
    try {
      const { redis, controllerId, leaseTtlMs } = this.o;
      let epoch = this.epoch;
      if (epoch === null) {
        // Cheap pre-check so followers do not burn epochs every attempt.
        if ((await redis.get(roomKeys(this.rid).lease)) !== null) return;
        epoch = await this.o.nextEpoch();
      }
      const r = await this.o.metrics.timeScript(this.o.instance, "acquire_lease", () =>
        acquireLease(redis, {
          rid: this.rid,
          controllerId,
          epoch,
          ttlMs: leaseTtlMs,
        }),
      );
      if (!r.ok) {
        this.loseLeadership(`FENCED (holder ${r.holder})`);
        return;
      }
      if (this.epoch !== epoch) {
        this.epoch = epoch;
        this.term++;
        this.hold.wake?.();
        this.o.log.info({ rid: this.rid, epoch }, "leadership acquired");
      }
      if (r.acquired) {
        this.ready = false;
        await this.waitReplicas();
      }
      if (!this.ready) await this.setupRoom(epoch);
      if (this.ready && !this.looping && !this.stopped) {
        this.o.metrics.updateRoom(this.rid, { leading: true });
        void this.tickLoop(this.term);
      }
    } catch (err) {
      this.o.log.error({ rid: this.rid, err }, "lease step failed; will retry");
    } finally {
      this.leaseBusy = false;
    }
  }

  /**
   * A room in `post` gets `end_at` capped at now (once per runner), so discovery stops leading it
   * after its grace window instead of running ticks forever (review #90).
   */
  private markEnded(): void {
    if (this.endMarked) return;
    this.endMarked = true;
    this.o.pool
      .query(
        "UPDATE room SET end_at = now() WHERE id = $1 AND (end_at IS NULL OR end_at > now())",
        [this.rid],
      )
      .catch((err) => {
        this.endMarked = false;
        this.o.log.warn({ rid: this.rid, err }, "could not mark room ended; will retry");
      });
  }

  private async waitReplicas(): Promise<void> {
    if (this.o.waitReplicas <= 0) return;
    try {
      const acked = await this.o.redis.wait(this.o.waitReplicas, 100);
      // Review H8 (ADR-0009): WAIT returns how many replicas acked in time; fewer than required means a
      // failover right now could lose this write.
      if (acked < this.o.waitReplicas) {
        this.o.metrics.waitShort++;
        this.o.log.warn(
          { rid: this.rid, acked, required: this.o.waitReplicas },
          "WAIT: fewer replicas acked than required",
        );
      }
    } catch (err) {
      this.o.log.warn({ rid: this.rid, err }, "WAIT failed");
    }
  }

  // ---------- room setup ----------
  private async setupRoom(epoch: number): Promise<void> {
    if (!this.config) await this.reloadConfig();
    if (
      !this.config &&
      (await restoreConfigIfMissing(this.o.pool, this.o.redis, this.rid, this.o.log))
    ) {
      await this.reloadConfig();
    }
    const cfg = this.config;
    if (!cfg) {
      this.o.log.warn({ rid: this.rid }, "no room config in Redis yet; not ticking");
      return;
    }
    const { redis, log } = this.o;
    const keys = roomKeys(this.rid);
    this.createdThisSetup = false;
    if (!(await redis.exists(keys.state))) {
      this.createdThisSetup = true;
      // PostgreSQL errors propagate: without knowing about a checkpoint we must not create an empty room.
      const cp = await this.o.store.latest(this.rid);
      const cap = (cfg.outflowPerMin / 60) * cfg.bucketBurstSec;
      await createRoom(redis, this.rid, {
        phase: cfg.mode === "safety_net" ? "dormant" : "idle",
        bucket: { tokens: cap, cap, ratePerMs: cfg.outflowPerMin / 60_000 },
      });
      if (cp) {
        // Before T0 nobody was admitted: come back in the same phase so the schedule, the cohort
        // freeze at T0 and reveal-key hiding all still apply (review #94).
        const preT0 = cp.phase === "idle" || cp.phase === "pre" || cp.phase === "dormant";
        const r = await restore(redis, {
          rid: this.rid,
          epoch,
          theta: cp.theta,
          seqHwm: cp.seqHwm,
          margin: this.o.restoreSeqMargin,
          cohortN: cp.cohortN,
          admittedCohort: cp.admittedCohort,
          admittedSeq: cp.admittedSeq,
          checkpointAtMs: cp.atMs,
          ...(preT0 ? { phase: cp.phase as "idle" | "pre" | "dormant" } : {}),
        });
        log.error(
          { rid: this.rid, checkpoint: cp, restored: r.ok },
          preT0
            ? `ROOM STATE MISSING IN REDIS: restored from PostgreSQL checkpoint in phase ${cp.phase} (before T0)`
            : "ROOM STATE MISSING IN REDIS: restored from PostgreSQL checkpoint; room is PAUSED, operator must resume",
        );
        if (cp.phase === "post") this.pendingCmd = { cmd: "post", by: "controller", at: 0 };
      } else {
        log.info(
          { rid: this.rid },
          `created room in phase ${cfg.mode === "safety_net" ? "dormant" : "idle"}`,
        );
      }
      this.resetCounters();
    } else {
      await this.floorAgainstCheckpoint(epoch);
    }
    this.revealKey = await ensureRevealKey(this.o.pool, redis, this.rid, this.o.kek, log);
    this.ready = true;
  }

  /**
   * Review H8: on every lease acquisition, compare what Redis holds with the latest PostgreSQL checkpoint.
   * Redis behind the checkpoint means writes were lost (a failover to a replica that had not received
   * them): apply the restore floors (seq ≥ HWM + margin, θ/counters = max, sv ≥ checkpoint ms) in one
   * atomic Lua call (`restore` in `floor` mode), without wiping or pausing the room.
   */
  private async floorAgainstCheckpoint(epoch: number): Promise<void> {
    const { redis, log } = this.o;
    try {
      const cp = await this.o.store.latest(this.rid);
      if (!cp) return;
      const k = roomKeys(this.rid);
      const [st, seqRaw] = await Promise.all([
        redis.hmget(k.state, "theta", "admittedCohort", "admittedSeq", "cohortN"),
        redis.get(k.seq),
      ]);
      const [theta, admittedCohort, admittedSeq, cohortN] = st.map((v) => Number(v ?? 0));
      const seq = Number(seqRaw ?? 0);
      const behind =
        seq < cp.seqHwm ||
        (theta ?? 0) < cp.theta ||
        (admittedCohort ?? 0) < cp.admittedCohort ||
        (admittedSeq ?? 0) < cp.admittedSeq ||
        (cohortN ?? 0) < cp.cohortN;
      if (!behind) return;
      const r = await restore(redis, {
        rid: this.rid,
        epoch,
        theta: cp.theta,
        seqHwm: cp.seqHwm,
        margin: this.o.restoreSeqMargin,
        cohortN: cp.cohortN,
        admittedCohort: cp.admittedCohort,
        admittedSeq: cp.admittedSeq,
        checkpointAtMs: cp.atMs,
        mode: "floor",
      });
      this.o.metrics.failoverFloors++;
      log.error(
        {
          rid: this.rid,
          checkpoint: cp,
          redis: { seq, theta, admittedCohort, admittedSeq, cohortN },
          applied: r.ok,
        },
        "REDIS BEHIND POSTGRES CHECKPOINT (lost writes after a failover?): applied restore floors",
      );
    } catch (err) {
      log.warn({ rid: this.rid, err }, "could not compare Redis with the checkpoint; continuing");
    }
  }

  /**
   * On every takeover: read back what the previous leader persisted (`dynOutflow`, `archivedAt`), the
   * phase baseline for phase events, and the stats baseline. Failures fall back to safe defaults.
   */
  private async initLeaderState(_term: number): Promise<void> {
    const { redis, log } = this.o;
    const cfg = this.config;
    const keys = roomKeys(this.rid);
    this.lastAimdAt = null;
    this.lastEmittedPhase = undefined;
    this.statsMinute = null;
    this.minuteGauges = null;
    this.statsJobs = [];
    this.postAt = null;
    this.postAtLookup = false;
    try {
      const [dyn, base, phase, archivedAt] = await Promise.all([
        redis.hget(keys.state, "dynOutflow"),
        redis.hget(keys.state, "dynOutflowBase"),
        redis.hget(keys.state, "phase"),
        redis.hget(keys.state, "archivedAt"),
      ]);
      const d = cfg?.dynamicOutflow;
      if (cfg && d) {
        const v = Number(dyn);
        // #126: when the published outflowPerMin differs from the one the persisted value was derived
        // from, an operator edited it while no controller led: restart AIMD from the new value.
        // A missing base (state written before wave 7) keeps the persisted value.
        const baseChanged = base !== null && Number(base) !== cfg.outflowPerMin;
        this.dynOutflow =
          dyn !== null && Number.isFinite(v) && v > 0 && !baseChanged
            ? clampOutflow(v, d)
            : clampOutflow(cfg.outflowPerMin, d);
      } else {
        this.dynOutflow = null;
      }
      this.archived = !!archivedAt;
      this.lastEmittedPhase = this.createdThisSetup ? null : ((phase as RoomPhase | null) ?? null);
      this.createdThisSetup = false;
    } catch (err) {
      log.warn({ rid: this.rid, err }, "could not read back leader state; using defaults");
      if (cfg?.dynamicOutflow)
        this.dynOutflow = clampOutflow(cfg.outflowPerMin, cfg.dynamicOutflow);
    }
  }

  private resetCounters(): void {
    this.prev = null;
    this.accAdvanceDtMs = 0;
    this.accRefillDtMs = 0;
    this.carry = 0;
    this.tracker.reset();
  }

  // ---------- tick loop ----------
  private async tickLoop(term: number): Promise<void> {
    this.looping = true;
    try {
      this.resetCounters();
      await this.initLeaderState(term);
      let nextAt = Date.now();
      while (!this.stopped && term === this.term && this.ready) {
        const cfg = this.config;
        const tickMs = Math.max(50, cfg?.tickMs ?? 1000);
        const wait = nextAt - Date.now();
        if (wait > 0) await sleepAbortable(wait, this.hold);
        if (this.stopped || term !== this.term || !this.ready) break;
        const started = Date.now();
        const lag = Math.max(0, started - nextAt);
        if (cfg) await this.tickOnce(cfg, started, lag);
        nextAt += tickMs;
        // Drift correction: skip missed slots instead of bursting to catch up.
        if (Date.now() - nextAt > tickMs) nextAt = Date.now();
      }
    } finally {
      this.looping = false;
    }
  }

  /** Review H7: puts a popped command back at the head of the list (`LPUSH`) so the next leader runs it. */
  private async requeueCommand(cmd: OperatorCommand | null, why: string): Promise<void> {
    if (!cmd?.raw) return;
    try {
      await this.o.redis.lpush(roomKeys(this.rid).cmds, cmd.raw);
      this.o.log.warn(
        { rid: this.rid, cmd: cmd.cmd, by: cmd.by, why },
        "operator command pushed back for the next leader",
      );
    } catch (err) {
      this.pendingCmd = cmd; // keep it in memory if Redis refused; the next tick retries
      this.o.log.error({ rid: this.rid, err }, "could not push the operator command back");
    }
  }

  private async popCommand(): Promise<OperatorCommand | null> {
    if (this.pendingCmd) {
      const c = this.pendingCmd;
      this.pendingCmd = null;
      return c;
    }
    const raw = await this.o.redis.lpop(roomKeys(this.rid).cmds);
    if (raw === null) return null;
    const c = parseCommand(raw);
    if (!c) this.o.log.warn({ rid: this.rid, raw }, "invalid operator command dropped");
    return c;
  }

  private async tickOnce(cfg: RoomConfigSnapshot, startedMs: number, lagMs: number): Promise<void> {
    const { redis, log, metrics } = this.o;
    const epoch = this.epoch;
    if (epoch === null) return;
    let cmd: OperatorCommand | null = null;
    try {
      cmd = await this.popCommand();
      const net = await this.safetyNetStep(cfg, epoch);
      if (net === "stop") {
        await this.requeueCommand(cmd, "safety-net step fenced");
        return;
      }
      const adv = this.accAdvanceDtMs;
      const sum = this.tracker.summary(this.prev?.updatedAt ?? 0);
      const outflow = this.outflowNow(cfg);
      const t = computeTick({
        advanceDtMs: adv,
        refillDtMs: this.accRefillDtMs,
        tickMs: cfg.tickMs,
        outflowPerMin: outflow,
        bucketBurstSec: cfg.bucketBurstSec,
        carry: this.carry,
        noShow: cfg.noShow,
        ...sum,
      });
      const res = await metrics.timeScript(this.o.instance, "tick", () =>
        tick(redis, {
          rid: this.rid,
          controllerId: this.o.controllerId,
          epoch,
          advanceN: t.advanceN,
          refillTokens: t.refillTokens,
          bucketCap: t.bucketCap,
          ratePerMs: t.ratePerMs,
          phaseCmd: cmd?.cmd ?? "",
          maxLogEntries: Math.ceil((cfg.queueNumberValiditySec * 1000) / cfg.tickMs) + 10,
          autoPreAtMs: isoToMs(cfg.prequeueStartAt),
          autoT0AtMs: isoToMs(cfg.startAt),
          autoEndAtMs: isoToMs(cfg.endAt),
          dynOutflowPerMin: cfg.dynamicOutflow ? outflow : null,
          dynOutflowBase: cfg.dynamicOutflow ? cfg.outflowPerMin : null,
        }),
      );
      if (!res.ok) {
        // Review H7: the command was LPOPed before the fenced tick. When the tick did not run (FENCED,
        // ROOM_NOT_FOUND) it goes back to the head of the list for the next leader; a genuinely invalid
        // transition is dropped, but loudly.
        const dropped = cmd;
        cmd = null;
        if (res.code === "FENCED") {
          await this.requeueCommand(dropped, "FENCED on tick");
          return this.loseLeadership("FENCED on tick");
        }
        if (res.code === "ROOM_NOT_FOUND") {
          await this.requeueCommand(dropped, "room state missing");
          this.ready = false; // state wiped: lease loop re-runs setup/restore
          log.error({ rid: this.rid }, "room state missing during tick");
          return;
        }
        if (dropped) {
          log.warn(
            { rid: this.rid, code: res.code, cmd: dropped.cmd, by: dropped.by, at: dropped.at },
            "operator command rejected (invalid transition); dropped",
          );
        }
        log.warn({ rid: this.rid, code: res.code, fields: res.fields }, "tick rejected");
        return;
      }
      if (cmd)
        log.info({ rid: this.rid, cmd: cmd.cmd, by: cmd.by, at: cmd.at }, "operator command");
      this.carry = t.carry;
      this.accAdvanceDtMs = 0;
      this.accRefillDtMs = 0;
      const prevTheta = this.prev?.theta ?? res.state.theta;
      this.absorb(res.state, outflow);
      this.observePhase(res.state, epoch);
      this.aimdMaybeStep(cfg, res.state);
      const nowOutflow = this.outflowNow(cfg);
      const win = this.tracker.summary(res.state.updatedAt);
      await this.publish(res.state, res.seq, cfg, nowOutflow);
      // Review H8: replicate θ moves and every operator command / phase change before relying on them.
      if (res.state.theta > prevTheta || cmd || res.state.phase !== this.lastTickPhase)
        await this.waitReplicas();
      this.maybeCheckpoint(res.state, res.seq);
      this.lastTickPhase = res.state.phase;
      if (res.state.phase === "post") this.markEnded();
      const waiting = Math.max(
        0,
        res.state.cohortN - res.state.admittedCohort + (res.seq - res.state.admittedSeq),
      );
      this.afterTick(cfg, res.state, res.seq, nowOutflow, waiting);
      metrics.updateRoom(this.rid, {
        theta: res.state.theta,
        waiting,
        outflowTargetPerMin: nowOutflow,
        outflowEffectivePerMin: Math.round(this.effectivePerMin * 100) / 100,
        noshowRatio:
          win.windowTarget > 0
            ? Math.min(1, Math.max(0, 1 - win.windowRedeemed / win.windowTarget))
            : 0,
        tickLagMs: lagMs,
        tickDurationMs: Date.now() - startedMs,
        phase: res.state.phase,
        ...(net
          ? { safetyNetActive: res.state.phase === "dormant" ? 0 : 1, safetyNetInflow: net.inflow }
          : {}),
      });
      metrics.observeTick(Date.now() - startedMs);
    } catch (err) {
      // Redis (or signing) error: never publish a guessed state; the TTL makes the Front API fail closed.
      metrics.tickErrors++;
      if (cmd) this.pendingCmd = cmd;
      log.error({ rid: this.rid, err }, "tick failed; retrying next tick");
    }
  }

  /**
   * Safety-net rooms (mode safety_net): one fenced Lua call per tick, before the tick, sums the pods'
   * inflow and applies activate/deactivate with hysteresis (state persisted in the room hash).
   * Failures other than fencing are logged and skipped: the room simply keeps its phase this tick.
   */
  private async safetyNetStep(
    cfg: RoomConfigSnapshot,
    epoch: number,
  ): Promise<{ inflow: number } | "stop" | null> {
    const sn = cfg.safetyNet;
    if (cfg.mode !== "safety_net" || !sn) return null;
    const { log, metrics } = this.o;
    const minuteMs = this.o.safetyNetMinuteMs;
    try {
      const r = await metrics.timeScript(this.o.instance, "safetynet", () =>
        safetyNetTick(this.o.redis, {
          rid: this.rid,
          controllerId: this.o.controllerId,
          epoch,
          activatePerMin: sn.activatePerMin,
          deactivatePerMin: sn.deactivatePerMin,
          deactivateAfterMin: sn.deactivateAfterMin,
          windowSec: Math.max(1, Math.round(minuteMs / 1000)),
          minuteMs,
        }),
      );
      if (!r.ok) {
        if (r.code === "FENCED") {
          this.loseLeadership("FENCED on safetynet");
          return "stop";
        }
        if (r.code === "ROOM_NOT_FOUND") {
          this.ready = false;
          log.error({ rid: this.rid }, "room state missing during safety-net step");
          return "stop";
        }
        log.warn({ rid: this.rid, code: r.code }, "safety-net step rejected");
        return null;
      }
      if (r.transition) {
        const to = r.transition === "activated" ? "active" : "dormant";
        metrics.countSafetyNetTransition(this.rid, to);
        log.info(
          { rid: this.rid, event: `safetynet_${r.transition}`, inflow: r.inflow, phase: r.phase },
          `safety net ${r.transition}`,
        );
      }
      return { inflow: r.inflow };
    } catch (err) {
      log.warn({ rid: this.rid, err }, "safety-net step failed; keeping the phase this tick");
      return null;
    }
  }

  // ---------- wave 6: domain events, notifications, stats, archive ----------

  /** `room.tazkarti_event_id`, cached for a minute (it only changes when the room is edited). */
  private async tazkartiEventId(): Promise<string | null> {
    const c = this.tazkartiId;
    if (c && Date.now() - c.at < 60_000) return c.v;
    const r = await this.o.pool.query<{ tazkarti_event_id: string | null }>(
      "SELECT tazkarti_event_id FROM room WHERE id = $1",
      [this.rid],
    );
    const v = r.rows[0]?.tazkarti_event_id ?? null;
    this.tazkartiId = { v, at: Date.now() };
    return v;
  }

  /** Writes `flowgate.room.phase_changed` once per transition this leader observes (id is deterministic). */
  private observePhase(s: RoomStateSnapshot, epoch: number): void {
    const from = this.lastEmittedPhase;
    const to = s.phase;
    if (from === undefined) {
      this.lastEmittedPhase = to; // takeover: the previous leader already announced this phase
      return;
    }
    if (from === to) return;
    this.lastEmittedPhase = to;
    if (to === "post") this.postAt = s.updatedAt;
    void this.emitPhaseChanged(from, to, s.updatedAt, epoch, s.t0At);
  }

  private async emitPhaseChanged(
    from: RoomPhase | null,
    to: RoomPhase,
    atMs: number,
    epoch: number,
    t0At: number,
  ): Promise<void> {
    let tid: string | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        tid = await this.tazkartiEventId();
        break;
      } catch (err) {
        if (attempt >= 5) {
          this.o.log.error(
            { rid: this.rid, err },
            "room.tazkarti_event_id unreadable; emitting phase_changed with null",
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    const env: RoomPhaseChangedEvent = envelope(
      eventId(`phase|${this.rid}|${epoch}|${to}|${t0At}|${atMs}`),
      "flowgate.room.phase_changed",
      atMs,
      { roomId: this.rid, from, to, tazkartiEventId: tid },
    );
    this.o.outbox.add({ routingKey: "flowgate.room.phase_changed", envelope: env });
    await this.o.outbox.flush();
    this.o.log.info({ rid: this.rid, from, to, epoch }, "phase changed");
  }

  private afterTick(
    cfg: RoomConfigSnapshot,
    s: RoomStateSnapshot,
    seq: number,
    outflow: number,
    waiting: number,
  ): void {
    this.observeMinute(s, seq, outflow, waiting);
    this.maybeNotify(cfg, { state: s, seq }, outflow);
    this.maybeArchive(s);
    void this.drainOutcomeStream();
    if (this.o.outbox.pending > 0) void this.o.outbox.flush();
  }

  /**
   * Review H11: moves queue-item outcomes from the room's Redis stream to `queue_item_outcome`
   * (idempotent inserts, XDEL after commit), off the tick path. Whoever leads drains; a failover only
   * means the next leader re-reads entries that were not yet deleted.
   */
  private async drainOutcomeStream(): Promise<void> {
    if (this.outcomesBusy) return;
    this.outcomesBusy = true;
    try {
      const batch = 500;
      for (let n = batch; n === batch && this.epoch !== null; ) {
        n = await drainOutcomes(this.o.redis, this.o.pool, this.rid, batch);
        this.o.metrics.outcomesDrained += n;
      }
    } catch (err) {
      this.o.log.warn({ rid: this.rid, err }, "outcome drain failed; will retry next tick");
    } finally {
      this.outcomesBusy = false;
    }
  }

  /** Per-minute stats (runbook F17): closes finished minutes in the background, never on the tick path. */
  private observeMinute(s: RoomStateSnapshot, seq: number, outflow: number, waiting: number): void {
    const len = this.o.statsMinuteMs;
    const m = minuteOf(s.updatedAt, len);
    if (this.statsMinute === null) {
      this.statsMinute = m;
    } else if (m > this.statsMinute) {
      const first = Math.max(this.statsMinute, m - 10 * len);
      if (this.minuteGauges) {
        for (let mm = first; mm < m; mm += len) {
          this.statsJobs.push({ minuteMs: mm, gauges: this.minuteGauges, seq });
        }
      }
      this.statsMinute = m;
    }
    this.minuteGauges = {
      queueSize: waiting,
      theta: s.theta,
      outflowTargetPerMin: outflow,
      outflowEffectivePerMin: Math.round(this.effectivePerMin * 100) / 100,
    };
    if (this.statsJobs.length > 0) void this.drainStats();
  }

  private async drainStats(): Promise<void> {
    if (this.statsBusy) return;
    this.statsBusy = true;
    try {
      while (this.statsJobs.length > 0) {
        const job = this.statsJobs[0];
        if (!job) break;
        const zc = await this.o.redis.zcard(roomKeys(this.rid).cohort);
        const ev = await closeMinute({
          pool: this.o.pool,
          redis: this.o.redis,
          rid: this.rid,
          minuteMs: job.minuteMs,
          lengthMs: this.o.statsMinuteMs,
          totalEnqueued: zc + job.seq,
          gauges: job.gauges,
        });
        this.statsJobs.shift();
        if (ev) {
          this.o.outbox.add(ev);
          await this.o.outbox.flush();
        }
      }
    } catch (err) {
      this.o.log.warn({ rid: this.rid, err }, "per-minute stats write failed; will retry");
    } finally {
      this.statsBusy = false;
    }
  }

  /** Notification sweep (≤ once per second of Redis time), off the tick path. */
  private maybeNotify(cfg: RoomConfigSnapshot, view: NotifyView, outflow: number): void {
    const n = cfg.notify;
    const s = view.state;
    if (!n?.enabled || s.phase !== "queue" || this.notifyBusy) return;
    if (s.updatedAt - this.lastNotifyAt < 1000) return;
    this.lastNotifyAt = s.updatedAt;
    this.notifyBusy = true;
    void (async () => {
      try {
        const tid = await this.tazkartiEventId();
        for (let i = 0; i < 20; i++) {
          const r = await sweepNotify({
            redis: this.o.redis,
            rid: this.rid,
            view,
            perMin: outflow,
            leadSec: n.leadSec,
            queuePageUrl: this.o.queuePageUrl,
            tazkartiEventId: tid,
            nowMs: s.updatedAt,
          });
          for (const e of r.events) this.o.outbox.add(e);
          await this.o.outbox.flush();
          if (r.popped < 500) break;
        }
      } catch (err) {
        this.o.log.warn({ rid: this.rid, err }, "notification sweep failed");
      } finally {
        this.notifyBusy = false;
      }
    })();
  }

  /** After `archiveAfterMs` in `post`: copy the room's items to PostgreSQL once, then mark `archivedAt`. */
  private maybeArchive(s: RoomStateSnapshot): void {
    if (s.raw.archivedAt) this.archived = true;
    if (s.phase !== "post" || this.archived || this.archiving) return;
    if (this.postAt === null) {
      if (!this.postAtLookup) {
        this.postAtLookup = true;
        void this.resolvePostAt(s.updatedAt);
      }
      return;
    }
    if (s.updatedAt - this.postAt < this.o.archiveAfterMs) return;
    this.archiving = true;
    const markAt = s.updatedAt;
    void (async () => {
      try {
        const n = await archiveRoomItems(this.o.pool, this.o.redis, this.rid);
        await this.o.redis.hset(roomKeys(this.rid).state, "archivedAt", String(markAt));
        this.archived = true;
        this.o.log.info({ rid: this.rid, items: n }, "room items archived to PostgreSQL");
      } catch (err) {
        this.o.log.warn({ rid: this.rid, err }, "archive failed; will retry");
      } finally {
        this.archiving = false;
      }
    })();
  }

  /** Took over a room already in `post`: the end time is `room.end_at` (capped when it ended, #90). */
  private async resolvePostAt(fallbackMs: number): Promise<void> {
    try {
      const r = await this.o.pool.query<{ ms: string | null }>(
        "SELECT (EXTRACT(EPOCH FROM end_at) * 1000)::bigint AS ms FROM room WHERE id = $1",
        [this.rid],
      );
      const ms = Number(r.rows[0]?.ms);
      this.postAt = Number.isFinite(ms) && ms > 0 ? Math.min(ms, fallbackMs) : fallbackMs;
    } catch (err) {
      this.postAtLookup = false;
      this.o.log.warn({ rid: this.rid, err }, "could not read room.end_at; will retry");
    }
  }

  /** Update counters/windows from a successful tick result (all times are Redis TIME). */
  private absorb(s: RoomStateSnapshot, outflowPerMin: number): void {
    const admittedTotal = s.admittedCohort + s.admittedSeq;
    const p = this.prev;
    if (p) {
      const interval = Math.max(0, s.updatedAt - p.updatedAt);
      const redeemedDelta = Math.max(0, s.redeemed - p.redeemed);
      const advancedDelta = Math.max(0, admittedTotal - p.admittedTotal);
      this.accRefillDtMs += interval;
      if (s.phase === "paused") this.tracker.reset();
      if (p.phase === "queue" && s.phase === "queue") {
        this.accAdvanceDtMs += interval;
        this.tracker.record({
          at: s.updatedAt,
          target: (outflowPerMin / 60_000) * interval,
          advanced: advancedDelta,
          redeemed: redeemedDelta,
        });
      }
      this.observedPerMin = ewmaRate(this.observedPerMin, redeemedDelta, interval);
      this.effectivePerMin = ewmaRate(this.effectivePerMin, advancedDelta, interval);
    }
    this.prev = {
      updatedAt: s.updatedAt,
      phase: s.phase,
      admittedTotal,
      redeemed: s.redeemed,
      theta: s.theta,
    };
  }

  private buildDoc(
    s: RoomStateSnapshot,
    cfg: RoomConfigSnapshot,
    outflowPerMin: number,
  ): RoomStateDoc {
    const hidden = s.phase === "idle" || s.phase === "pre";
    return {
      v: s.sv,
      rid: this.rid,
      phase: s.phase,
      startsAt: cfg.startAt,
      theta: s.theta,
      revealKey: hidden ? null : this.revealKey,
      cohortN: s.cohortN,
      admittedCohort: s.admittedCohort,
      admittedSeq: s.admittedSeq,
      // With dynamic outflow this is the effective AIMD value, not the configured start value.
      rateTargetPerMin: outflowPerMin,
      rateObservedPerMin: Math.round(this.observedPerMin * 100) / 100,
      usersAheadCap: cfg.usersAheadCap,
      pollAfterSec: cfg.pollAfterSec,
      message: cfg.message,
      layoutRef: cfg.layoutRef,
      issuedAt: s.updatedAt,
    };
  }

  private async publish(
    s: RoomStateSnapshot,
    _seq: number,
    cfg: RoomConfigSnapshot,
    outflowPerMin: number,
  ): Promise<void> {
    const epoch = this.epoch;
    if (epoch === null) return;
    const key = this.o.stateKeyring.active;
    const jws = signState(this.buildDoc(s, cfg, outflowPerMin), {
      kid: key.kid,
      privateKey: key.privateKey,
    });
    const r = await this.o.metrics.timeScript(this.o.instance, "publish_state", () =>
      publishState(this.o.redis, {
        rid: this.rid,
        controllerId: this.o.controllerId,
        epoch,
        jws,
        ttlMs: 10 * cfg.tickMs,
      }),
    );
    if (!r.ok) this.loseLeadership("FENCED on publish");
  }

  private maybeCheckpoint(s: RoomStateSnapshot, seq: number): void {
    const epoch = this.epoch;
    const now = Date.now();
    if (
      epoch === null ||
      this.checkpointInFlight ||
      now - this.lastCheckpointAt < this.o.checkpointIntervalMs
    )
      return;
    this.checkpointInFlight = true;
    this.lastCheckpointAt = now;
    // Fire and forget: PostgreSQL latency or outages never delay a tick.
    this.o.store
      .write({
        rid: this.rid,
        epoch,
        theta: s.theta,
        seqHwm: seq,
        cohortN: s.cohortN,
        admittedCohort: s.admittedCohort,
        admittedSeq: s.admittedSeq,
        phase: s.phase,
        atMs: s.updatedAt,
      })
      .then(() => {
        this.o.metrics.checkpointsWritten++;
      })
      .catch((err) => {
        this.o.metrics.checkpointFailures++;
        this.lastCheckpointAt = 0; // retry on the next tick
        this.o.log.warn({ rid: this.rid, err }, "checkpoint failed; will retry");
      })
      .finally(() => {
        this.checkpointInFlight = false;
      });
  }
}
