import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  type AdmissionClaims,
  b64uEncode,
  queueUrl,
  type RoomPhase,
  type TryPassRequest,
  type TryPassResponse,
} from "@flowgate/protocol";
import { signAdmission } from "@flowgate/protocol/node";
import { inflowFlush, tryPass } from "@flowgate/redis-scripts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { FrontConfig } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { IntegrationConfigStore } from "./integrationConfig.ts";
import type { FrontMetrics } from "./metrics.ts";
import type { RedisRouter, RoutedRedis } from "./redisRouter.ts";
import type { CachedRoom } from "./roomConfig.ts";

/**
 * In-memory try-pass inflow counter (doc 30 §4.7). `hit()` is memory only; once per second the pod
 * flushes one `inflow-flush` call per room that saw traffic (field `{podId}:{epochSec}`).
 */
export class InflowCounter {
  private counts = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly router: RedisRouter,
    private readonly log: { warn(obj: Record<string, unknown>, msg: string): void },
    readonly podId: string = `${process.env.POD_NAME ?? hostname()}.${process.pid}.${randomUUID().slice(0, 4)}`,
    private readonly intervalMs = 1000,
  ) {}

  hit(rid: string): void {
    this.counts.set(rid, (this.counts.get(rid) ?? 0) + 1);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  /** Flushes everything counted so far. Failures put the count back (next flush) and never throw. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(() => this.flushOnce());
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    const batch = this.counts;
    if (batch.size === 0) return;
    this.counts = new Map();
    await Promise.all(
      [...batch].map(async ([rid, count]) => {
        try {
          const routed = await this.router.forRoom(rid);
          if (!routed) return;
          await inflowFlush(routed.redis, { rid, podId: this.podId, count });
        } catch (e) {
          this.counts.set(rid, (this.counts.get(rid) ?? 0) + count);
          this.log.warn({ rid, err: (e as Error).message }, "inflow flush failed");
        }
      }),
    );
  }
}

/** What the try-pass route needs from `buildApp` (its closures), so app.ts stays untouched otherwise. */
export interface TryPassContext {
  cfg: FrontConfig;
  integrations: IntegrationConfigStore;
  metrics: FrontMetrics;
  inflow: InflowCounter;
  nowSec: () => number;
  /** Verifies the connector HMAC signature; throws 401. Returns the integration id. */
  connectorAuth: (req: FastifyRequest) => { iid: string };
  requireIntegrationRoom: (iid: string, rid: string) => Promise<void>;
  requireRoom: (rid: string) => Promise<CachedRoom>;
  withRedis: <T>(
    rid: string,
    script: string,
    fn: (redis: RoutedRedis["redis"]) => Promise<T>,
    onShed?: () => T | undefined,
  ) => Promise<T>;
  ridLabel: (rid: string) => string;
  targetAllowed: (target: string, allowlist: string[], dev: boolean) => boolean;
  RID: string;
}

/** How long (s) a room's last try-pass phase answers for it while Redis calls are being shed. */
const ACTIVE_PHASE_MEMORY_SEC = 30;
const MAX_REMEMBERED_ROOMS = 10_000;

export function registerTryPass(app: FastifyInstance, c: TryPassContext): void {
  // Review H1: last try-pass phase per room, so an overloaded pod can still answer "queue" for an
  // active room without touching Redis (the Front API never sheds try-pass with a 429).
  const lastPhase = new Map<string, { phase: RoomPhase; at: number }>();
  app.post<{ Params: { rid: string }; Body: TryPassRequest }>(
    "/v1/rooms/:rid/try-pass",
    {
      schema: {
        params: {
          type: "object",
          required: ["rid"],
          properties: { rid: { type: "string", pattern: c.RID } },
        },
        body: {
          type: "object",
          required: ["clientIpHash", "ua", "url"],
          additionalProperties: false,
          properties: {
            clientIpHash: { type: "string", minLength: 1, maxLength: 128 },
            ua: { type: "string", maxLength: 1024 },
            url: { type: "string", minLength: 1, maxLength: 2048 },
            idh: { type: "string", minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req, reply: FastifyReply): Promise<TryPassResponse> => {
      const rid = req.params.rid;
      const auth = c.connectorAuth(req);
      await c.requireIntegrationRoom(auth.iid, rid);
      const room = await c.requireRoom(rid);
      const rc = room.config;
      if (rc.mode !== "safety_net" || !rc.safetyNet) {
        throw new HttpError("BAD_REQUEST", { message: "room is not a safety-net room" });
      }
      const { url } = req.body;
      if (!c.targetAllowed(url, rc.targetAllowlist, c.cfg.dev)) {
        throw new HttpError("BAD_REQUEST", { message: "target not allowed" });
      }
      const baseUrl = await c.integrations.queueBaseUrl(auth.iid);
      if (!baseUrl) throw new HttpError("INTERNAL", { message: "integration has no queueBaseUrl" });

      // Counted in memory for every authenticated try-pass, whatever the answer.
      c.inflow.hit(rid);
      const r = await c.withRedis(
        rid,
        "try-pass",
        (redis) => tryPass(redis, { rid }),
        () => {
          const last = lastPhase.get(rid);
          const active = last && (last.phase === "queue" || last.phase === "paused");
          return active && c.nowSec() - last.at <= ACTIVE_PHASE_MEMORY_SEC
            ? { ok: true as const, decision: "queue" as const, phase: last.phase }
            : undefined;
        },
      );
      if (r.ok) {
        if (lastPhase.size >= MAX_REMEMBERED_ROOMS) lastPhase.clear();
        lastPhase.set(rid, { phase: r.phase, at: c.nowSec() });
      }
      if (!r.ok) throw new HttpError(r.code === "ROOM_NOT_FOUND" ? "ROOM_NOT_FOUND" : "INTERNAL");
      reply.header("cache-control", "no-store");
      c.metrics.tryPass.inc({ rid: c.ridLabel(rid), decision: r.decision });
      if (r.decision === "queue") {
        return { decision: "queue", queueUrl: queueUrl(baseUrl, rid, url) };
      }
      const iat = c.nowSec();
      const claims: AdmissionClaims = {
        rid,
        qid: b64uEncode(randomBytes(16)),
        rt: "safetynet",
        iat,
        exp: iat + rc.admissionTtlSec,
        tgt: url,
        sv: rc.sessionValidityMin,
        sm: rc.sessionMode,
        jti: b64uEncode(randomBytes(16)),
        iph: req.body.clientIpHash,
        ...(req.body.idh ? { idh: req.body.idh } : {}),
      };
      return {
        decision: "pass",
        admissionToken: signAdmission(claims, c.cfg.keyrings.admission.active),
        expiresIn: rc.admissionTtlSec,
      };
    },
  );
}
