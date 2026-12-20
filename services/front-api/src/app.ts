import { randomBytes, randomInt } from "node:crypto";
import type { Attestor } from "@flowgate/attestation";
import { upsertAbuseMinutes, upsertRuleHits } from "@flowgate/db";
import {
  type AbuseReason,
  type AdmissionClaims,
  API_ERROR_STATUS,
  type ApiErrorCode,
  b64uEncode,
  type ChallengeClaims,
  type ChallengeRequest,
  type ChallengeResponse,
  type EnqueuePhase,
  type EnqueueRequest,
  type EnqueueResponse,
  FIFO_BASE,
  type FlowGateKeyUse,
  HEADERS,
  QUERY_TOKEN,
  type RedeemResponse,
  type RoomConfigSnapshot,
  type RoomInfo,
  type TicketClaims,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import {
  CONNECTOR_AUTH_HEADERS,
  decryptKey,
  deterministicQid,
  type Ed25519Jwk,
  encryptKey,
  hashIdentity,
  hashIpPrefix,
  randomCohortKey,
  signAdmission,
  signChallenge,
  signTicket,
  verifyChallenge,
  verifyConnectorRequest,
  verifyIdentityHandoff,
  verifyPow,
  verifyTicket,
} from "@flowgate/protocol/node";
import { DirectoryUnavailableError, UnknownRedisInstanceError } from "@flowgate/redis-pool";
import { cancel, consume, enqueue, redeem, roomKeys, ticketStatus } from "@flowgate/redis-scripts";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  LogController,
} from "fastify";
import type { Pool } from "pg";
import { AbuseAggregator } from "./abuse.ts";
import { requestFacts, ruleSetFor, type Verdict } from "./accessRules.ts";
import { challengeTerms, requiredDiff } from "./attestation.ts";
import { ATTEST_BODY_LIMIT, challengeBodySchema, registerAttestRoutes } from "./attestRoutes.ts";
import type { CaptchaVerifier } from "./captcha.ts";
import type { FrontConfig } from "./config.ts";
import { HttpError, toProblem } from "./errors.ts";
import type { Identity, IdentityVerifier } from "./identity.ts";
import { IntegrationConfigStore } from "./integrationConfig.ts";
import { inviteHash, normalizeInviteCode, verifyInviteToken } from "./invite.ts";
import {
  type EnqueueResult,
  type FailClosedReason,
  FrontMetrics,
  type RedeemResult,
  UNKNOWN_RID,
} from "./metrics.ts";
import { Outbox } from "./outbox.ts";
import { KeyedRateLimiter } from "./rateLimit.ts";
import type { RedisRouter, RoutedRedis } from "./redisRouter.ts";
import { type CachedRoom, RoomConfigCache } from "./roomConfig.ts";
import { InflowCounter, registerTryPass } from "./tryPass.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** Raw JSON body, kept for connector request signature verification. */
    rawBody?: string;
  }
  interface FastifyInstance {
    outbox: Outbox;
    /** Prometheus registry; served on the separate metrics listener, never on the public port. */
    metrics: FrontMetrics;
    /** Abuse-analytics counters (tests flush them explicitly). */
    abuse: AbuseAggregator;
    /** Per-pod try-pass inflow counter (flushed to Redis every second). */
    inflow: InflowCounter;
  }
}

export interface AppDeps {
  /** Resolves a room to its Valkey instance (one Lua call per request on that instance). */
  router: RedisRouter;
  pg: Pick<Pool, "query">;
  config: FrontConfig;
  /** Epoch ms. Used for token timestamps and in-memory limits (never for queue decisions). */
  clock?: () => number;
  captcha: CaptchaVerifier;
  identity: IdentityVerifier | null;
  /** Native-app attestation (D19); null/absent = every challenge is a normal PoW challenge. */
  attestor?: Attestor | null;
  logger?: boolean | { level: string };
  /** Set false to skip the pub/sub subscriber (tests). */
  subscribeConfig?: boolean;
  roomConfigRefreshMs?: number;
  outboxIntervalMs?: number;
  /** Abuse-analytics flush period (default 10 s). */
  abuseFlushMs?: number;
}

const RID = "^[a-z0-9][a-z0-9-]{1,62}$";
const QID = "^[A-Za-z0-9_-]{22}$";
const MAX_JWS = 4096;
/** Review H16: an unknown room is negatively cached for 30 s (state and info). */
const NOT_FOUND_CACHE = "public, max-age=30";
const STATE_CACHE = "public, max-age=1, stale-while-revalidate=2, stale-if-error=30";

const ridParams = {
  type: "object",
  required: ["rid"],
  properties: { rid: { type: "string", pattern: RID } },
} as const;
const ridQidParams = {
  type: "object",
  required: ["rid", "qid"],
  properties: { rid: { type: "string", pattern: RID }, qid: { type: "string", pattern: QID } },
} as const;

const scriptCode = (code: string): ApiErrorCode =>
  code in API_ERROR_STATUS ? (code as ApiErrorCode) : "INTERNAL";

function headerString(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
}

function bearer(req: FastifyRequest): string | undefined {
  const h = headerString(req, "authorization");
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h) : null;
  return m?.[1];
}

/** `https` absolute URL (http only for localhost in dev) starting with an allowlisted prefix. */
export function targetAllowed(target: string, allowlist: string[], dev: boolean): boolean {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const localhost = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(dev && localhost && u.protocol === "http:")) return false;
  return allowlist.some((prefix) => {
    try {
      const p = new URL(prefix);
      // Same origin (so "https://a.com" cannot match "https://a.com.evil"), then path prefix.
      return (
        u.origin === p.origin && u.pathname.startsWith(p.pathname) && target.startsWith(prefix)
      );
    } catch {
      return false;
    }
  });
}

/** Suppresses Fastify's per-request lines (the default serializer logs client IPs); we log rid/qid only. */
class NoRequestLogging extends LogController {
  override isLogDisabled(): boolean {
    return true;
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { router, config: cfg } = deps;
  const clock = deps.clock ?? Date.now;
  const nowSec = () => Math.floor(clock() / 1000);

  const app = Fastify({
    logger: deps.logger ?? { level: process.env.LOG_LEVEL ?? "info" },
    bodyLimit: 4096,
    logController: new NoRequestLogging(),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });

  const rooms = new RoomConfigCache(router, app.log, {
    refreshMs: deps.roomConfigRefreshMs,
    subscribe: deps.subscribeConfig,
  });
  const outbox = new Outbox(deps.pg, app.log, { intervalMs: deps.outboxIntervalMs });
  const integrations = new IntegrationConfigStore(deps.pg, clock, {
    log: app.log,
    onStale: () => metrics.integrationStale.inc(),
  });
  const ticketLimiter = new KeyedRateLimiter(30_000, 100_000, clock);
  // Abuse counters live in memory and are flushed off the request path (wave 5).
  const abuse = new AbuseAggregator(
    async (b) => {
      await upsertAbuseMinutes(deps.pg, b.counts);
      await upsertRuleHits(deps.pg, b.ruleHits);
    },
    app.log,
    { flushMs: deps.abuseFlushMs, clock },
  );
  await rooms.start();
  outbox.start();
  abuse.start();
  app.addHook("onClose", async () => {
    await rooms.close();
    await outbox.close();
    await abuse.close();
  });
  app.decorate("abuse", abuse);
  app.decorate("outbox", outbox);
  const metrics = new FrontMetrics();
  app.decorate("metrics", metrics);

  // Legacy snapshots may still say captcha.mode "risk" (no risk engine exists; admin-api rejects it now).
  // Treat it as "always" when a siteKey exists (never silently off), otherwise "off"; warn once per room.
  const warnedLegacyRisk = new Set<string>();
  function effectiveCaptchaMode(
    captcha: { mode: string; siteKey: string | null },
    rid: string,
  ): "off" | "always" {
    if (captcha.mode === "always") return "always";
    if (captcha.mode !== "risk") return "off";
    const eff = captcha.siteKey ? "always" : "off";
    if (!warnedLegacyRisk.has(rid)) {
      warnedLegacyRisk.add(rid);
      app.log.warn({ rid, effective: eff }, `legacy captcha.mode "risk" treated as ${eff}`);
    }
    return eff;
  }

  // ---------- plumbing ----------
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string", bodyLimit: 4096 },
    (req, body, done) => {
      const raw = typeof body === "string" ? body : body.toString("utf8");
      req.rawBody = raw;
      if (raw === "") return done(null, undefined);
      try {
        done(null, JSON.parse(raw));
      } catch {
        done(Object.assign(new Error("invalid JSON"), { statusCode: 400 }), undefined);
      }
    },
  );

  const corsAny = cfg.corsOrigins.includes("*");
  app.addHook("onRequest", async (req, reply) => {
    const origin = headerString(req, "origin");
    if (origin && (corsAny || cfg.corsOrigins.includes(origin))) {
      reply.header("access-control-allow-origin", corsAny ? "*" : origin);
      if (!corsAny) reply.header("vary", "Origin");
      reply.header("access-control-expose-headers", "Retry-After, ETag");
      if (req.method === "OPTIONS") {
        return reply
          .header("access-control-allow-methods", "GET, POST, OPTIONS")
          .header(
            "access-control-allow-headers",
            `content-type, authorization, ${HEADERS.ticket}, ${HEADERS.identity}, if-none-match`,
          )
          .header("access-control-max-age", "600")
          .code(204)
          .send();
      }
    }
  });
  app.addHook("onSend", async (_req, reply) => {
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-content-type-options", "nosniff");
  });
  app.addHook("onResponse", async (req, reply) => {
    const p = req.params as { rid?: string; qid?: string } | undefined;
    const route = req.routeOptions?.url ?? "_unmatched";
    metrics.httpRequests.inc({ route, method: req.method, status: String(reply.statusCode) });
    metrics.httpDuration.observe({ route }, reply.elapsedTime / 1000);
    req.log.info(
      {
        route: req.routeOptions?.url,
        rid: p?.rid,
        qid: p?.qid,
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      "request",
    );
  });

  const problem = (reply: FastifyReply, e: HttpError) => {
    if (e.retryAfterSec !== undefined) reply.header("retry-after", String(e.retryAfterSec));
    return reply
      .code(e.status)
      .header("content-type", "application/problem+json")
      .send(JSON.stringify(toProblem(e)));
  };
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof HttpError) return problem(reply, err);
    if (err.validation || (err.statusCode && err.statusCode < 500)) {
      return problem(
        reply,
        new HttpError("BAD_REQUEST", {
          message: err.validation ? "invalid request" : err.message,
          status: err.validation ? 400 : (err.statusCode ?? 400),
        }),
      );
    }
    req.log.error({ err: err.message }, "unhandled error");
    return problem(reply, new HttpError("INTERNAL", { message: "internal error" }));
  });
  app.setNotFoundHandler((_req, reply) =>
    problem(reply, new HttpError("BAD_REQUEST", { message: "not found", status: 404 })),
  );

  // Routes with an optional body get `{}` so strict body schemas still apply.
  const defaultBody = async (req: FastifyRequest) => {
    if (req.body === undefined) req.body = {};
  };

  // ---------- helpers ----------
  const clientIp = (req: FastifyRequest): string => {
    const cf = cfg.trustProxy ? headerString(req, "cf-connecting-ip") : undefined;
    const ip = cf ?? req.socket.remoteAddress;
    if (!ip) throw new HttpError("BAD_REQUEST", { message: "client address unavailable" });
    return ip;
  };
  const ipHash = (ip: string): string => {
    try {
      return hashIpPrefix(cfg.hashPepper, ip);
    } catch {
      throw new HttpError("BAD_REQUEST", { message: "invalid client address" });
    }
  };
  /** In-memory access-rule verdict for this request (null = no rule matched). */
  const accessVerdict = (req: FastifyRequest, room: CachedRoom, ip: string, iph: string) => {
    const facts = requestFacts(req.headers, ip, iph, cfg);
    return { facts, verdict: ruleSetFor(room.config.accessRules).evaluate(facts, clock()) };
  };
  /** Counts a rejection for abuse analytics; never throws and never does I/O. */
  const countAbuse = (
    req: FastifyRequest,
    rid: string,
    reason: AbuseReason,
    iph: string | undefined,
    ruleId?: string,
  ) => {
    if (!iph) return;
    abuse.record(rid, reason, iph, requestFacts(req.headers, "", iph, cfg).country, ruleId);
  };
  const blockIfRuled = (req: FastifyRequest, rid: string, iph: string, v: Verdict | null) => {
    if (v?.action !== "block") return;
    countAbuse(req, rid, "rule_blocked", iph, v.ruleId);
    throw new HttpError("BLOCKED_BY_RULE");
  };
  const ridLabel = (rid: string) => (rooms.known(rid) ? rid : UNKNOWN_RID);
  const failClosed = (rid: string, reason: FailClosedReason) =>
    metrics.failClosed.inc({ rid: ridLabel(rid), reason });
  /** Maps infrastructure failures (directory, unknown instance, Redis) to a fail-closed 503. */
  const unavailable = (rid: string, e: unknown, reason: FailClosedReason): HttpError => {
    if (e instanceof HttpError) return e;
    failClosed(rid, reason);
    return new HttpError("UNAVAILABLE", {
      message: "service temporarily unavailable",
      retryAfterSec: 2,
    });
  };
  /** Resolves the room's instance (in memory) or fails closed. Null: unknown room. */
  const routeFor = async (rid: string): Promise<RoutedRedis | null> => {
    try {
      return await router.forRoom(rid);
    } catch (e) {
      const reason =
        e instanceof DirectoryUnavailableError || e instanceof UnknownRedisInstanceError
          ? "directory_unavailable"
          : "redis_error";
      throw unavailable(rid, e, reason);
    }
  };
  const runTimed = async <T>(
    rid: string,
    routed: RoutedRedis,
    script: string,
    fn: (redis: RoutedRedis["redis"]) => Promise<T>,
  ): Promise<T> => {
    const t0 = performance.now();
    try {
      return await fn(routed.redis);
    } catch (e) {
      metrics.redisErrors.inc({ instance: routed.instance, script });
      throw unavailable(rid, e, "redis_error");
    } finally {
      metrics.redisDuration.observe(
        { instance: routed.instance, script },
        (performance.now() - t0) / 1000,
      );
    }
  };
  // Overload shedding (runbook F19): at most `redisMaxInflight` concurrent script calls per Valkey
  // instance and pod. Above it the request is refused (429 + jittered Retry-After), never admitted.
  const inflightByInstance = new Map<string, number>();
  /** Runs one Lua script call on the room's instance, timed, with Redis failures failing closed. */
  const withRedis = async <T>(
    rid: string,
    script: string,
    fn: (redis: RoutedRedis["redis"]) => Promise<T>,
    /**
     * Review H1: `try-pass` is never shed (a 429 would make the connector's fail policy decide).
     * When the shedder would have refused it, this callback may answer instead (without Redis);
     * returning undefined runs the call anyway.
     */
    onShed?: () => T | undefined,
  ): Promise<T> => {
    const routed = await routeFor(rid);
    if (!routed) throw new HttpError("ROOM_NOT_FOUND");
    // The CDN-cached room state read is exempt: it must keep answering while scripts are shed.
    if (script === "state") return runTimed(rid, routed, script, fn);
    const inflight = inflightByInstance.get(routed.instance) ?? 0;
    if (inflight >= cfg.redisMaxInflight && script === "try-pass") {
      const answer = onShed?.();
      if (answer !== undefined) {
        metrics.shed.inc({ instance: routed.instance, route: script });
        return answer;
      }
    } else if (inflight >= cfg.redisMaxInflight) {
      metrics.shed.inc({ instance: routed.instance, route: script });
      throw new HttpError("TOO_MANY_REQUESTS", {
        message: "server busy, retry shortly",
        retryAfterSec: randomInt(1, 4),
      });
    }
    inflightByInstance.set(routed.instance, inflight + 1);
    try {
      return await runTimed(rid, routed, script, fn);
    } finally {
      inflightByInstance.set(routed.instance, (inflightByInstance.get(routed.instance) ?? 1) - 1);
    }
  };
  const requireRoom = async (rid: string): Promise<CachedRoom> => {
    let room: CachedRoom | null;
    try {
      room = await rooms.get(rid);
    } catch (e) {
      throw unavailable(
        rid,
        e,
        e instanceof DirectoryUnavailableError || e instanceof UnknownRedisInstanceError
          ? "directory_unavailable"
          : "redis_error",
      );
    }
    if (!room) throw new HttpError("ROOM_NOT_FOUND");
    return room;
  };
  const checkTicket = (raw: string, rid: string): TicketClaims => {
    try {
      if (raw.length > MAX_JWS) throw new Error("too long");
      const t = verifyTicket(raw, { keys: cfg.keyrings.ticket.verify, nowSec: nowSec() });
      if (t.rid !== rid) throw new Error("rid mismatch");
      return t;
    } catch {
      throw new HttpError("INVALID_TICKET");
    }
  };
  const readTicket = (req: FastifyRequest, rid: string): TicketClaims => {
    const raw = headerString(req, HEADERS.ticket);
    if (!raw) throw new HttpError("INVALID_TICKET", { message: "missing ticket" });
    return checkTicket(raw, rid);
  };
  const ticketKey = async (rid: string, t: TicketClaims): Promise<number> => {
    if (t.k !== undefined) {
      if (!Number.isSafeInteger(t.k) || t.k < FIFO_BASE) throw new HttpError("INVALID_TICKET");
      return t.k;
    }
    if (!t.ke) throw new HttpError("INVALID_TICKET");
    const key = (await requireRoom(rid)).revealKey ?? (await rooms.revealKey(rid));
    if (!key) throw new HttpError("NOT_YET_ELIGIBLE");
    try {
      return decryptKey(t.ke, key);
    } catch {
      throw new HttpError("INVALID_TICKET");
    }
  };
  const signTicketFor = async (
    room: CachedRoom,
    p: { qid: string; k: number; ph: EnqueuePhase; tgt: string; idh?: string; iph?: string },
  ): Promise<string> => {
    const iat = nowSec();
    const claims: TicketClaims = {
      rid: room.config.rid,
      qid: p.qid,
      tgt: p.tgt,
      iat,
      exp: iat + room.config.itemTtlSec,
      ph: p.ph,
      ...(p.idh ? { idh: p.idh } : {}),
      ...(p.iph ? { iph: p.iph } : {}),
    };
    if (p.ph === "pre") {
      const key = room.revealKey ?? (await rooms.revealKey(room.config.rid));
      if (!key) throw new HttpError("INTERNAL", { message: "room reveal key missing" });
      claims.ke = encryptKey(p.k, key);
    } else {
      claims.k = p.k;
    }
    return signTicket(claims, cfg.keyrings.ticket.active);
  };
  const connectorAuth = (req: FastifyRequest) => {
    const headers: Record<string, string | undefined> = {};
    for (const h of Object.values(CONNECTOR_AUTH_HEADERS)) headers[h] = headerString(req, h);
    const r = verifyConnectorRequest(
      {
        method: req.method,
        pathWithQuery: req.raw.url ?? req.url,
        body: req.rawBody ?? "",
        headers,
      },
      cfg.integrationKeys,
      nowSec(),
    );
    if (!r.ok) throw new HttpError("UNAUTHORIZED", { message: "bad connector signature" });
    return r;
  };

  /** Connector calls are limited to rooms in the integration's latest published snapshot (#37). */
  const requireIntegrationRoom = async (iid: string, rid: string) => {
    if (!(await integrations.allowsRoom(iid, rid))) {
      throw new HttpError("FORBIDDEN", { message: "integration is not allowed for this room" });
    }
  };

  /**
   * Who is the visitor? Order: Tazkarti bearer JWT (native apps), then the web login hand-off the
   * connector put in the queue URL fragment (`x-flowgate-identity`, rid-bound, HMAC with the
   * integration keys), else nobody. A credential that does not verify is "no login": the caller
   * never learns which part failed (review #112).
   */
  const resolveIdentity = async (req: FastifyRequest, rid: string): Promise<Identity | null> => {
    const token = bearer(req);
    if (token && deps.identity) {
      const id = await deps.identity.verify(token);
      if (id) {
        metrics.identity.inc({ source: "jwt" });
        return id;
      }
    }
    const handoff = headerString(req, HEADERS.identity);
    if (handoff) {
      const c = verifyIdentityHandoff(handoff, {
        keys: cfg.integrationKeys,
        rid,
        nowSec: nowSec(),
      });
      if (c) {
        metrics.identity.inc({ source: "handoff" });
        return { userId: c.sub };
      }
    }
    metrics.identity.inc({ source: token || handoff ? "invalid" : "none" });
    return null;
  };

  /** Precedence: token, then code, then the verified userId. No invite at all: Lua answers INVITE_REQUIRED. */
  const resolveInvite = (
    rid: string,
    presented: EnqueueRequest["invite"],
    identity: Identity | null,
  ): { mode: "set" | "user"; hash?: string } => {
    if (presented?.token) {
      const ih = verifyInviteToken(presented.token, cfg.inviteKeyring, rid, nowSec());
      if (!ih) throw new HttpError("INVITE_INVALID", { message: "invite token rejected" });
      return { mode: "set", hash: ih };
    }
    if (presented?.code) {
      const key = normalizeInviteCode(presented.code);
      if (!key) throw new HttpError("INVITE_INVALID", { message: "invite code rejected" });
      return { mode: "set", hash: inviteHash(cfg.hashPepper, rid, "code", key) };
    }
    if (identity)
      return { mode: "user", hash: inviteHash(cfg.hashPepper, rid, "userId", identity.userId) };
    return { mode: "set" };
  };

  const ENQUEUE_RESULT: Partial<Record<ApiErrorCode, EnqueueResult>> = {
    CHALLENGE_FAILED: "challenge_failed",
    CAPTCHA_REQUIRED: "captcha_required",
    ROOM_NOT_OPEN: "closed",
    ROOM_ENDED: "closed",
    ROOM_PAUSED: "closed",
    BLOCKED_BY_RULE: "blocked",
  };
  const REDEEM_RESULT: Partial<Record<ApiErrorCode, RedeemResult>> = {
    NOT_YET_ELIGIBLE: "not_yet",
    RATE_LIMITED: "throttled",
    ELIGIBILITY_EXPIRED: "expired",
    INVALID_TICKET: "invalid",
    MAX_REDIRECTS: "invalid",
    CANCELLED: "invalid",
    ALREADY_USED: "invalid",
  };
  const capIgnoredLogged = new Set<string>();
  /** The cap applies only to fixed sessions (the server cannot see a sliding session expire). */
  const concurrencyCap = (rc: RoomConfigSnapshot) => {
    if (rc.concurrencyCap == null) return undefined;
    if (rc.sessionMode !== "f") {
      if (!capIgnoredLogged.has(rc.rid)) {
        capIgnoredLogged.add(rc.rid);
        app.log.warn({ rid: rc.rid }, "concurrencyCap ignored: sessionMode is not fixed");
      }
      return undefined;
    }
    return { max: rc.concurrencyCap, sessionMs: rc.sessionValidityMin * 60_000 };
  };
  const countEnqueue = async (rid: string, fn: () => Promise<EnqueueResponse>) => {
    try {
      const r = await fn();
      metrics.enqueue.inc({ rid: ridLabel(rid), result: r.existing ? "existing" : "ok" });
      return r;
    } catch (e) {
      const result = e instanceof HttpError ? ENQUEUE_RESULT[e.code] : undefined;
      if (result) metrics.enqueue.inc({ rid: ridLabel(rid), result });
      throw e;
    }
  };
  const countRedeem = async (rid: string, fn: () => Promise<RedeemResponse>) => {
    try {
      const r = await fn();
      metrics.redeem.inc({ rid: ridLabel(rid), result: "ok" });
      return r;
    } catch (e) {
      const result = e instanceof HttpError ? REDEEM_RESULT[e.code] : undefined;
      if (result) metrics.redeem.inc({ rid: ridLabel(rid), result });
      throw e;
    }
  };

  // ---------- health ----------
  app.get("/healthz", async () => ({ ok: true }));
  // Readiness = this pod can route rooms. Not tied to any Valkey instance or to PostgreSQL after the
  // directory's first load: one failed instance must not take every room offline (review #82).
  // Per-instance health is in /metrics and alerts; affected rooms answer 503 (fail closed).
  app.get("/readyz", async (_req, reply) => {
    const ok = await router.ready().catch(() => false);
    if (!ok) return reply.code(503).send({ ready: false });
    return { ready: true };
  });

  // ---------- challenge ----------
  app.post<{ Params: { rid: string } }>(
    "/v1/rooms/:rid/challenge",
    {
      bodyLimit: ATTEST_BODY_LIMIT,
      schema: { params: ridParams, body: challengeBodySchema },
      preValidation: defaultBody,
    },
    async (req, reply): Promise<ChallengeResponse> => {
      const room = await requireRoom(req.params.rid);
      const ip = clientIp(req);
      const iph = ipHash(ip);
      const { verdict } = accessVerdict(req, room, ip, iph);
      blockIfRuled(req, room.config.rid, iph, verdict);
      // `allow` rules (trusted networks) skip the proof of work, never the queue.
      const allowed = verdict?.action === "allow";
      const terms = allowed
        ? { diff: 0 }
        : await challengeTerms(deps.attestor, room.config, req.body as ChallengeRequest, iph);
      const claims: ChallengeClaims = {
        rid: room.config.rid,
        nonce: b64uEncode(randomBytes(16)),
        ipp: iph,
        diff: terms.diff,
        algo: "scrypt-lz",
        exp: nowSec() + 120,
        ...(terms.att ? { att: terms.att } : {}),
      };
      reply.header("cache-control", "no-store");
      return {
        challenge: signChallenge(claims, cfg.keyrings.challenge.active),
        algo: "scrypt-lz",
      };
    },
  );

  registerAttestRoutes(app, {
    attestor: deps.attestor ?? null,
    ipp: (req) => ipHash(clientIp(req)),
    now: clock,
  });

  // ---------- enqueue ----------
  app.post<{ Params: { rid: string }; Body: EnqueueRequest }>(
    "/v1/rooms/:rid/enqueue",
    {
      schema: {
        params: ridParams,
        body: {
          type: "object",
          required: ["challenge", "solution", "target", "idempotencyKey"],
          additionalProperties: false,
          properties: {
            challenge: { type: "string", maxLength: MAX_JWS },
            solution: { type: "string", maxLength: 32 },
            captchaToken: { type: "string", maxLength: 2048 },
            target: { type: "string", maxLength: 2048 },
            idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
            locale: { enum: ["ar", "en"] },
            invite: {
              type: "object",
              additionalProperties: false,
              properties: {
                code: { type: "string", minLength: 1, maxLength: 64 },
                token: { type: "string", minLength: 1, maxLength: MAX_JWS },
              },
            },
            notify: { type: "boolean" },
          },
        },
      },
    },
    (req, reply): Promise<EnqueueResponse> =>
      countEnqueue(req.params.rid, async () => {
        const rid = req.params.rid;
        const body = req.body;
        const room = await requireRoom(rid);
        const rc = room.config;
        const ip = clientIp(req);
        const iph = ipHash(ip);
        const { verdict } = accessVerdict(req, room, ip, iph);
        blockIfRuled(req, rid, iph, verdict);

        let ch: ChallengeClaims;
        try {
          ch = verifyChallenge(body.challenge, {
            keys: cfg.keyrings.challenge.verify,
            nowSec: nowSec(),
          });
        } catch {
          throw new HttpError("CHALLENGE_FAILED", { message: "invalid or expired challenge" });
        }
        if (ch.rid !== rid || ch.ipp !== iph) {
          countAbuse(req, rid, "challenge_reuse", iph);
          throw new HttpError("CHALLENGE_FAILED", { message: "challenge does not match caller" });
        }

        if (!targetAllowed(body.target, rc.targetAllowlist, cfg.dev)) {
          throw new HttpError("BAD_REQUEST", { message: "target not allowed" });
        }

        let idh: string | undefined;
        let identity: Identity | null = null;
        if (rc.identityPolicy !== "none") {
          identity = await resolveIdentity(req, rid);
          if (identity) idh = hashIdentity(cfg.hashPepper, identity.userId);
          else if (rc.identityPolicy === "required") throw new HttpError("ROOM_REQUIRES_LOGIN");
        }
        // Invite-only rooms: resolve the single-use invite hash now (cheap, before the proof of work);
        // the Lua call consumes it atomically. A verified login can also match a `userId` list.
        const invite =
          rc.access === "invite" ? resolveInvite(rid, body.invite, identity) : undefined;
        // Notification opt-in needs a verified login and a room that offers it; otherwise ignored.
        const notifyUid =
          body.notify === true && rc.notify?.enabled && identity ? identity.userId : undefined;

        const allowed = verdict?.action === "allow";
        const diff = requiredDiff(ch, rc);
        if (!allowed && !verifyPow(ch.nonce, body.solution, diff)) {
          countAbuse(req, rid, "pow_failed", iph);
          throw new HttpError("CHALLENGE_FAILED", { message: "proof of work rejected" });
        }

        // A `challenge` rule forces CAPTCHA whatever the room's mode; `allow` exempts from it.
        if (
          !allowed &&
          (verdict?.action === "challenge" || effectiveCaptchaMode(rc.captcha, rid) === "always")
        ) {
          if (!body.captchaToken) throw new HttpError("CAPTCHA_REQUIRED");
          if (!(await deps.captcha.verify(body.captchaToken, ip))) {
            countAbuse(req, rid, "captcha_failed", iph);
            throw new HttpError("CAPTCHA_REQUIRED");
          }
        }

        // Deterministic for anonymous visitors too (finding #35): a retry of a lost reply with the same
        // challenge and idempotency key lands on the same item; any other replay fails the PoW NX check.
        const qid = deterministicQid(
          cfg.roomSecret,
          rid,
          idh ?? `anon:${ch.nonce}:${body.idempotencyKey}`,
        );
        const res = await withRedis(rid, "enqueue", (redis) =>
          enqueue(redis, {
            rid,
            qid,
            kRand: randomCohortKey(),
            tgt: body.target,
            idh,
            iph: ch.ipp,
            invite,
            notifyUid,
            itemTtlMs: rc.itemTtlSec * 1000,
            pow: rc.pow.enabled
              ? { nonce: ch.nonce, ttlMs: Math.max(1, ch.exp - nowSec() + 5) * 1000 }
              : undefined,
          }),
        );
        let existing = false;
        if (!res.ok) {
          if (res.code !== "ALREADY_IN_QUEUE") {
            // The PoW nonce was already spent: a replayed challenge.
            if (res.code === "CHALLENGE_FAILED") countAbuse(req, rid, "challenge_reuse", iph);
            throw new HttpError(scriptCode(res.code));
          }
          existing = true;
        }
        if (!("k" in res)) throw new HttpError("INTERNAL");
        const ticket = await signTicketFor(room, {
          qid,
          k: res.k,
          ph: res.ph,
          tgt: body.target,
          idh,
          iph: ch.ipp,
        });
        reply.code(existing ? 200 : 201).header("cache-control", "no-store");
        return {
          ticket,
          qid,
          phase: res.ph,
          stateUrl: `${cfg.publicBaseUrl}/v1/rooms/${rid}/state`,
          existing,
        };
      }),
  );

  // ---------- state / info ----------
  /** Marks a ROOM_NOT_FOUND from these two read routes as cacheable (negative caching, H16). */
  const negativeCache = async <T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpError && e.status === 404)
        reply.header("cache-control", NOT_FOUND_CACHE);
      throw e;
    }
  };
  app.get<{ Params: { rid: string } }>(
    "/v1/rooms/:rid/state",
    { schema: { params: ridParams } },
    async (req, reply) => {
      const rid = req.params.rid;
      const jws = await negativeCache(reply, () =>
        withRedis(rid, "state", (redis) => redis.get(roomKeys(rid).stateJws)),
      );
      if (!jws) {
        failClosed(rid, "no_state");
        // Fail closed: never invent a state.
        reply.header("retry-after", "2").header("cache-control", "max-age=1");
        throw new HttpError("UNAVAILABLE", { message: "room state unavailable" });
      }
      return reply
        .header("content-type", "application/jose")
        .header("cache-control", STATE_CACHE)
        .send(jws);
    },
  );

  app.get<{ Params: { rid: string } }>(
    "/v1/rooms/:rid/info",
    { schema: { params: ridParams } },
    async (req, reply): Promise<RoomInfo> => {
      const c = (await negativeCache(reply, () => requireRoom(req.params.rid))).config;
      reply.header("cache-control", "public, max-age=60");
      return {
        rid: c.rid,
        title: c.title,
        venue: c.venue,
        startsAt: c.startAt,
        defaultLocale: c.defaultLocale,
        identityPolicy: c.identityPolicy,
        captcha:
          // A `challenge` access rule can demand CAPTCHA in a room whose mode is off/risk.
          (effectiveCaptchaMode(c.captcha, c.rid) !== "off" ||
            (c.accessRules ?? []).some((r) => r.action === "challenge")) &&
          c.captcha.siteKey
            ? { provider: "turnstile", siteKey: c.captcha.siteKey }
            : null,
        bookingWindowSec: c.queueNumberValiditySec,
        configVersion: c.version,
        showUsersAhead: c.showUsersAhead,
        access: c.access ?? "public",
        notifyAvailable: (c.notify?.enabled ?? false) && c.identityPolicy !== "none",
      };
    },
  );

  // ---------- ticket status ----------
  app.get<{ Params: { rid: string; qid: string } }>(
    "/v1/rooms/:rid/tickets/:qid",
    { schema: { params: ridQidParams } },
    async (req, reply): Promise<TicketStatusResponse> => {
      const { rid, qid } = req.params;
      const t = readTicket(req, rid);
      if (t.qid !== qid) throw new HttpError("INVALID_TICKET");
      const wait = ticketLimiter.hit(qid);
      if (wait > 0) {
        countAbuse(req, rid, "rate_limited", t.iph);
        throw new HttpError("TOO_MANY_REQUESTS", { retryAfterSec: Math.ceil(wait / 1000) });
      }
      const room = await requireRoom(rid);
      const s = await withRedis(rid, "ticket_status", (redis) =>
        ticketStatus(redis, {
          rid,
          qid,
          validityMs: room.config.queueNumberValiditySec * 1000,
        }),
      );
      if (!s.ok) throw new HttpError(scriptCode(s.code));
      reply.header("cache-control", "no-store");
      return {
        status: s.status,
        eligible: s.eligible,
        usersAhead: s.ahead,
        eligibleUntil: s.eligibleUntil,
      };
    },
  );

  // ---------- redeem ----------
  app.post<{ Params: { rid: string }; Body: { ticket: string } }>(
    "/v1/rooms/:rid/redeem",
    {
      schema: {
        params: ridParams,
        body: {
          type: "object",
          required: ["ticket"],
          additionalProperties: false,
          properties: { ticket: { type: "string", maxLength: MAX_JWS } },
        },
      },
    },
    (req, reply): Promise<RedeemResponse> =>
      countRedeem(req.params.rid, async () => {
        const rid = req.params.rid;
        const t = checkTicket(req.body.ticket, rid);
        const room = await requireRoom(rid);
        const rc = room.config;
        if (!targetAllowed(t.tgt, rc.targetAllowlist, cfg.dev)) {
          throw new HttpError("BAD_REQUEST", { message: "target not allowed" });
        }
        const k = await ticketKey(rid, t);
        const r = await withRedis(rid, "redeem", (redis) =>
          redeem(redis, {
            rid,
            qid: t.qid,
            ticketK: k,
            validityMs: rc.queueNumberValiditySec * 1000,
            maxRedirects: rc.maxRedirects,
            // The ticket is verified (signature + exp): a lost item is rebuilt from it (review #81).
            rebuildTtlMs: t.exp * 1000 - Date.now(),
            tgt: t.tgt,
            // The ticket carries no separate enqueue time; `iat` (issued at enqueue) stands in (#124).
            enqAtMs: t.iat * 1000,
            cap: concurrencyCap(rc),
          }),
        );
        if (!r.ok) {
          if (r.code === "RATE_LIMITED") {
            const retryAfterSec = Math.ceil(r.retryAfterMs / 1000) + randomInt(0, 3);
            throw new HttpError("RATE_LIMITED", { retryAfterSec });
          }
          throw new HttpError(scriptCode(r.code));
        }
        const iat = nowSec();
        const claims: AdmissionClaims = {
          rid,
          qid: t.qid,
          rt: "queue",
          iat,
          exp: iat + rc.admissionTtlSec,
          tgt: t.tgt,
          sv: rc.sessionValidityMin,
          sm: rc.sessionMode,
          jti: b64uEncode(randomBytes(16)),
          ...(t.idh ? { idh: t.idh } : {}),
          ...(t.iph ? { iph: t.iph } : {}),
        };
        const admissionToken = signAdmission(claims, cfg.keyrings.admission.active);
        if (r.first) {
          outbox.push({ rid, qid: t.qid, status: "redeemed", redirects: r.redirects, at: clock() });
        }
        const url = new URL(t.tgt);
        url.searchParams.set(QUERY_TOKEN, admissionToken);
        reply.header("cache-control", "no-store");
        return { redirectUrl: url.toString(), admissionToken, expiresIn: rc.admissionTtlSec };
      }),
  );

  // ---------- consume ----------
  app.post<{ Params: { jti: string }; Body: { rid: string } }>(
    "/v1/admissions/:jti/consume",
    {
      schema: {
        params: {
          type: "object",
          required: ["jti"],
          properties: { jti: { type: "string", pattern: QID } },
        },
        body: {
          type: "object",
          required: ["rid"],
          additionalProperties: false,
          properties: { rid: { type: "string", pattern: RID } },
        },
      },
    },
    async (req, reply) => {
      const auth = connectorAuth(req);
      await requireIntegrationRoom(auth.iid, req.body.rid);
      const room = await requireRoom(req.body.rid);
      const r = await withRedis(req.body.rid, "consume", (redis) =>
        consume(redis, {
          rid: req.body.rid,
          jti: req.params.jti,
          ttlMs: room.config.admissionTtlSec * 1000 + 60_000,
        }),
      );
      if (!r.ok) throw new HttpError("ALREADY_USED");
      return reply.code(204).send();
    },
  );

  // ---------- try-pass (safety net, wave 5) ----------
  const inflow = new InflowCounter(router, app.log);
  inflow.start();
  app.decorate("inflow", inflow);
  app.addHook("onClose", () => inflow.close());
  registerTryPass(app, {
    cfg,
    integrations,
    metrics,
    inflow,
    nowSec,
    connectorAuth,
    requireIntegrationRoom,
    requireRoom,
    withRedis,
    ridLabel,
    targetAllowed,
    RID,
  });

  // ---------- cancel ----------
  app.post<{ Params: { rid: string; qid: string }; Body: { reason?: "completed" | "cancelled" } }>(
    "/v1/rooms/:rid/tickets/:qid/cancel",
    {
      schema: {
        params: ridQidParams,
        body: {
          type: "object",
          additionalProperties: false,
          properties: { reason: { enum: ["completed", "cancelled"] } },
        },
      },
      preValidation: defaultBody,
    },
    async (req, reply) => {
      const { rid, qid } = req.params;
      let reason: "completed" | "cancelled" = "cancelled";
      if (headerString(req, CONNECTOR_AUTH_HEADERS.signature)) {
        const auth = connectorAuth(req);
        await requireIntegrationRoom(auth.iid, rid);
        if (!req.body.reason) throw new HttpError("BAD_REQUEST", { message: "reason required" });
        reason = req.body.reason;
      } else {
        const t = readTicket(req, rid);
        if (t.qid !== qid) throw new HttpError("INVALID_TICKET");
      }
      const r = await withRedis(rid, "cancel", (redis) => cancel(redis, { rid, qid, reason }));
      if (!r.ok) throw new HttpError(scriptCode(r.code));
      outbox.push({ rid, qid, status: reason, redirects: 0, at: clock() });
      return reply.code(204).send();
    },
  );

  // ---------- JWKS ----------
  app.get("/.well-known/flowgate-jwks.json", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=3600");
    // Review H13: each key names the one JWS purpose it may sign; verifiers select by purpose.
    const tag = (keys: Ed25519Jwk[], fg_use: FlowGateKeyUse): Ed25519Jwk[] =>
      keys.map((k) => ({ ...k, fg_use }));
    return {
      keys: [
        ...tag(cfg.keyrings.state.publicJwks, "state"),
        ...tag(cfg.keyrings.admission.publicJwks, "admission"),
        ...tag(cfg.keyrings.snapshot.publicJwks, "snapshot"),
      ],
    };
  });

  // ---------- integration config ----------
  app.get<{ Params: { iid: string } }>(
    "/v1/integrations/:iid/config",
    {
      schema: {
        params: {
          type: "object",
          required: ["iid"],
          properties: { iid: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } },
        },
      },
    },
    async (req, reply) => {
      const key = bearer(req);
      const row = key ? await integrations.get(req.params.iid) : null;
      const ok = row && key && IntegrationConfigStore.readKeyMatches(key, row.readKeyHash);
      if (!row || !ok) {
        reply.header("www-authenticate", "Bearer");
        throw new HttpError("UNAUTHORIZED");
      }
      const etag = `"v${row.version}"`;
      reply.header("etag", etag).header("cache-control", "private, no-cache");
      const inm = headerString(req, "if-none-match");
      const matches =
        inm !== undefined &&
        (inm.trim() === "*" || inm.split(",").some((v) => v.trim().replace(/^W\//, "") === etag));
      if (matches) return reply.code(304).send();
      return reply.header("content-type", "application/jose").send(row.jws);
    },
  );

  return app;
}
