import { createHash } from "node:crypto";
import {
  ConfigValidationError,
  getRoom,
  PublishError,
  type PublishRoomResult,
  publishRoom,
  pushSnapshotToRedis,
  republishRoom,
  writeAudit,
} from "@flowgate/db";
import type { PublishRoomResponse, RoomConfigSnapshot, RoomDraft } from "@flowgate/protocol";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import type { Logger } from "pino";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { RedisRouter } from "../redis/redis-router.ts";
import { CONFIG, LOGGER, POOL } from "../tokens.ts";
import { inTx } from "../util.ts";
import { BUCKET_CAPACITY, loadDraft } from "./draft.ts";

/** A snapshot patch, or a function computing it inside the publish transaction (room row locked). */
export type SnapshotPatch =
  Partial<RoomConfigSnapshot> | ((c: PoolClient) => Promise<Partial<RoomConfigSnapshot>>);

/** Config problems from `@flowgate/db` may start with their own code: `access.noLists: text`. */
function configIssue(m: string) {
  const x = /^([A-Za-z]+(?:\.[A-Za-z]+)+): (.*)$/s.exec(m);
  return x ? issue("", x[1] as string, x[2] as string) : issue("", "config", m);
}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * Publishing of room config versions, plus the background retry of failed Redis pushes.
 */
@Injectable()
export class RoomPublisher implements OnModuleDestroy {
  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(RedisRouter) private readonly redis: RedisRouter,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  onModuleDestroy(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * Runs `task` again with exponential backoff (ADMIN_REPUBLISH_*) until it resolves `true`
   * (done); a throw or `false` means "try again". Gives up after `republishMaxAttempts`.
   */
  retryInBackground(label: string, task: () => Promise<boolean>, attempt = 1): void {
    if (this.closed || attempt > this.cfg.republishMaxAttempts) {
      if (!this.closed) this.log.error({ label }, "giving up on background retry");
      return;
    }
    const delay = this.cfg.republishBaseMs * 2 ** (attempt - 1);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      task()
        .then((done) => {
          if (!done) this.retryInBackground(label, task, attempt + 1);
          else this.log.info({ label, attempt }, "background retry succeeded");
        })
        .catch(() => this.retryInBackground(label, task, attempt + 1));
    }, delay);
    timer.unref();
    this.timers.add(timer);
  }

  /** Retries `republishRoom` until Redis accepts the snapshot. */
  private scheduleRetry(rid: string): void {
    this.retryInBackground(`push ${rid}`, async () => {
      const r = await republishRoom(this.pool, await this.redis.forRoom(rid), rid);
      return r.redisPushed;
    });
  }

  private result(r: { version: number; hash: string; redisPushed: boolean }, rid: string) {
    if (!r.redisPushed) this.scheduleRetry(rid);
    const out: PublishRoomResponse = {
      version: r.version,
      hash: r.hash,
      redisPushed: r.redisPushed,
    };
    return out;
  }

  /** Publishes the full current draft as the next version. */
  async publishDraft(rid: string, actor: string): Promise<PublishRoomResponse> {
    let r: PublishRoomResult;
    try {
      r = await publishRoom(this.pool, await this.redis.forRoom(rid), rid, actor, {
        draft: (db) => loadDraft(db, rid),
      });
    } catch (err) {
      throw this.mapError(err);
    }
    return this.result(r, rid);
  }

  /**
   * Publishes a new version built from the LATEST PUBLISHED snapshot with `patch` applied, so
   * unrelated unpublished draft edits are not published by an operator action or a layout publish.
   * Falls back to publishing the draft when the room has never been published.
   * `rowUpdate` runs in the same transaction (draft column changes + audit).
   */
  async publishPatched(
    rid: string,
    actor: string,
    action: string,
    patchOrFn: SnapshotPatch,
    rowUpdate?: (c: PoolClient) => Promise<void>,
    draftPatch: Partial<RoomDraft> = {},
  ): Promise<PublishRoomResponse> {
    const done = await inTx(this.pool, async (c) => {
      const room = await getRoom(c, rid, true);
      if (!room) throw new AdminError("NOT_FOUND", `room ${rid} not found`);
      if (room.status === "archived") throw new AdminError("CONFLICT", "room is archived");
      if (rowUpdate) await rowUpdate(c);
      if (room.version === 0) return null; // never published
      const { rows } = await c.query(
        "SELECT snapshot, draft FROM room_config_version WHERE room_id = $1 AND version = $2",
        [rid, room.version],
      );
      const base = rows[0]?.snapshot as RoomConfigSnapshot | undefined;
      if (!base) return null;
      const baseDraft = rows[0]?.draft as RoomDraft | null;
      const draft = baseDraft ? { ...baseDraft, ...draftPatch } : null;
      const version = room.version + 1;
      const patch = typeof patchOrFn === "function" ? await patchOrFn(c) : patchOrFn;
      const snapshot: RoomConfigSnapshot = {
        ...base,
        ...patch,
        version,
        publishedAt: new Date().toISOString(),
      };
      if (snapshot.bucketBurstSec * snapshot.outflowPerMin < 60)
        throw validationFailed([
          issue(
            "perMin",
            BUCKET_CAPACITY,
            `bucketBurstSec (${snapshot.bucketBurstSec}) × outflowPerMin must be >= 60`,
          ),
        ]);
      const json = JSON.stringify(snapshot);
      const hash = sha(json);
      await c.query(
        `INSERT INTO room_config_version (room_id, version, snapshot, hash, published_by, draft)
         VALUES ($1,$2,$3::jsonb,$4,$5,$6::jsonb)`,
        [rid, version, json, hash, actor, draft ? JSON.stringify(draft) : null],
      );
      await c.query("UPDATE room SET version = $2, updated_at = now() WHERE id = $1", [
        rid,
        version,
      ]);
      await writeAudit(c, {
        actor,
        action,
        entity: "room",
        entityId: rid,
        before: { version: room.version },
        after: { version, hash, patch },
      });
      return { snapshot, hash };
    });
    if (done === null) return this.publishDraft(rid, actor);
    let pushed = true;
    try {
      await pushSnapshotToRedis(await this.redis.forRoom(rid), done.snapshot);
    } catch (err) {
      pushed = false;
      this.log.warn({ rid, err }, "redis push failed after publish; will retry");
    }
    return this.result(
      { version: done.snapshot.version, hash: done.hash, redisPushed: pushed },
      rid,
    );
  }

  private mapError(err: unknown): unknown {
    if (err instanceof PublishError) {
      if (err.code === "ROOM_NOT_FOUND") return new AdminError("NOT_FOUND", err.message);
      return new AdminError("CONFLICT", err.message);
    }
    if (err instanceof ConfigValidationError) return validationFailed(err.issues.map(configIssue));
    return err;
  }
}
