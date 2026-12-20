import type { RoomConfigSnapshot, RoomPhase, RoomStateDoc } from "@flowgate/protocol";
import { type Keyring, signState } from "@flowgate/protocol/node";
import {
  acquireLease,
  createRoom,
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
import type { CheckpointStore } from "./checkpoint.ts";
import { computeTick, ewmaRate, FlowTracker } from "./computeTick.ts";
import type { Metrics } from "./metrics.ts";
import { ensureRevealKey, type Kek, restoreConfigIfMissing } from "./roomSecrets.ts";

export interface RunnerOptions {
  controllerId: string;
  /** Connection to the Valkey instance that hosts this room. */
  redis: Redis;
  /** Name of that instance (metrics label, logs). */
  instance: string;
  pool: pg.Pool;
  kek: Kek;
  store: CheckpointStore;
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
    this.o.metrics.removeRoom(this.rid);
  }

  async reloadConfig(): Promise<void> {
    try {
      const raw = await this.o.redis.get(roomKeys(this.rid).config);
      const c = parseRoomConfig(this.rid, raw);
      if (c) {
        this.config = c;
        this.tracker.setValidityMs(c.queueNumberValiditySec * 1000);
      }
    } catch (err) {
      this.o.log.warn({ rid: this.rid, err }, "room config unreadable; keeping the previous one");
    }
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
      await this.o.redis.wait(this.o.waitReplicas, 100);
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
    if (!(await redis.exists(keys.state))) {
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
    }
    this.revealKey = await ensureRevealKey(this.o.pool, redis, this.rid, this.o.kek, log);
    this.ready = true;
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
      if (net === "stop") return;
      const adv = this.accAdvanceDtMs;
      const sum = this.tracker.summary(this.prev?.updatedAt ?? 0);
      const t = computeTick({
        advanceDtMs: adv,
        refillDtMs: this.accRefillDtMs,
        tickMs: cfg.tickMs,
        outflowPerMin: cfg.outflowPerMin,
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
        }),
      );
      if (!res.ok) {
        cmd = null; // consumed by the script (or invalid) either way
        if (res.code === "FENCED") return this.loseLeadership("FENCED on tick");
        if (res.code === "ROOM_NOT_FOUND") {
          this.ready = false; // state wiped: lease loop re-runs setup/restore
          log.error({ rid: this.rid }, "room state missing during tick");
          return;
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
      this.absorb(res.state, cfg);
      const win = this.tracker.summary(res.state.updatedAt);
      await this.publish(res.state, res.seq, cfg);
      if (res.state.theta > prevTheta) await this.waitReplicas();
      this.maybeCheckpoint(res.state, res.seq);
      this.lastTickPhase = res.state.phase;
      if (res.state.phase === "post") this.markEnded();
      metrics.updateRoom(this.rid, {
        theta: res.state.theta,
        waiting: Math.max(
          0,
          res.state.cohortN - res.state.admittedCohort + (res.seq - res.state.admittedSeq),
        ),
        outflowTargetPerMin: cfg.outflowPerMin,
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

  /** Update counters/windows from a successful tick result (all times are Redis TIME). */
  private absorb(s: RoomStateSnapshot, cfg: RoomConfigSnapshot): void {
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
          target: (cfg.outflowPerMin / 60_000) * interval,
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

  private buildDoc(s: RoomStateSnapshot, cfg: RoomConfigSnapshot): RoomStateDoc {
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
      rateTargetPerMin: cfg.outflowPerMin,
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
  ): Promise<void> {
    const epoch = this.epoch;
    if (epoch === null) return;
    const key = this.o.stateKeyring.active;
    const jws = signState(this.buildDoc(s, cfg), { kid: key.kid, privateKey: key.privateKey });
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
