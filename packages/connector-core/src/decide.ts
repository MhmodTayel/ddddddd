import {
  type AdmissionClaims,
  type AdmissionReason,
  b64uDecode,
  type ConnectorRoomConfig,
  cookieName,
  HEADERS,
  IDENTITY_HANDOFF_FRAGMENT,
  JWS_TYP,
  QUERY_TOKEN,
  queueUrl,
  TRY_PASS_ACTIVE_MEMORY_SEC,
  type TryPassRequest,
} from "@flowgate/protocol";
import type { SessionCookieFields } from "@flowgate/protocol/node";
import { defaultCrypto } from "#default-crypto";
import { clearCookie, serializeSetCookie } from "./cookie.ts";
import type { ConnectorCrypto } from "./crypto.ts";
import { type CompiledRules, compileRules, matchRule } from "./matcher.ts";
import {
  type ConnectorContext,
  type ConnectorRequest,
  type Decision,
  type DecisionDetail,
  type FlowGateVisitor,
  isRealQid,
  NATIVE_CLIENT_HEADER,
  NATIVE_CLIENT_VALUE,
  type ResponseHeaders,
} from "./types.ts";

const NO_STORE = { "cache-control": "no-store" } as const;

/** Lifetime of the web login hand-off appended to the queue URL (contract max is 600). */
const IDENTITY_HANDOFF_TTL_SEC = 300;

/** Linked-room pass (double-queue exemption, F15). */
const EXEMPT_REASON: AdmissionReason = "exempt";

const compiledCache = new WeakMap<object, CompiledRules>();
function compiledFor(ctx: ConnectorContext): CompiledRules {
  if (ctx.compiled) return ctx.compiled;
  let c = compiledCache.get(ctx.snapshot);
  if (!c) {
    c = compileRules(ctx.snapshot.rules);
    compiledCache.set(ctx.snapshot, c);
  }
  return c;
}

/** Remove `flowgate_token` from the query string, leaving other parameters byte-for-byte intact. */
export function stripToken(url: URL): string {
  const u = new URL(url.toString());
  if (u.search) {
    const kept = u.search
      .slice(1)
      .split("&")
      .filter((p) => p !== "" && decodeURIComponent(p.split("=")[0] ?? "") !== QUERY_TOKEN);
    u.search = kept.length ? `?${kept.join("&")}` : "";
  }
  return u.toString();
}

function readToken(req: ConnectorRequest, url: URL): string | undefined {
  return url.searchParams.get(QUERY_TOKEN) ?? req.headers[HEADERS.token] ?? undefined;
}

interface Keys {
  activeKid: string;
  activeKey: Uint8Array;
  /** The active secret as configured (base64url), for the identity hand-off. */
  activeSecret: string;
  verify: Map<string, Uint8Array>;
}
function buildKeys(ctx: ConnectorContext): Keys {
  const verify = new Map<string, Uint8Array>();
  let active: { kid: string; key: Uint8Array; secret: string } | undefined;
  for (const s of ctx.integrationKeys) {
    const key = b64uDecode(s.secret);
    verify.set(s.kid, key);
    if (s.status === "active") active = { kid: s.kid, key, secret: s.secret };
  }
  if (!active) throw new Error("integrationKeys has no active key");
  return { activeKid: active.kid, activeKey: active.key, activeSecret: active.secret, verify };
}

interface Env {
  req: ConnectorRequest;
  ctx: ConnectorContext;
  crypto: ConnectorCrypto;
  url: URL;
  cleanUrl: string;
  keys: Keys;
  native: boolean;
}

interface Session {
  fields: SessionCookieFields;
  via: "cookie" | "header";
}

async function identityOk(
  env: Env,
  room: ConnectorRoomConfig,
  idh: string | undefined,
): Promise<boolean> {
  if (!room.identityRequired) return true;
  if (!env.req.userId || !idh) return false;
  return idh === (await env.crypto.hashIdentity(env.ctx.pepper, env.req.userId));
}

async function readSession(
  env: Env,
  rid: string,
  room: ConnectorRoomConfig,
): Promise<Session | undefined> {
  const candidates: Array<[string | undefined, Session["via"]]> = [
    [env.req.cookies[cookieName(rid)], "cookie"],
    [env.req.headers[HEADERS.session], "header"],
  ];
  for (const [value, via] of candidates) {
    if (!value) continue;
    const r = await env.crypto.parseSessionCookie(value, env.keys.verify, env.ctx.nowSec);
    if (r.ok && r.fields.rid === rid && (await identityOk(env, room, r.fields.idh))) {
      return { fields: r.fields, via };
    }
  }
  return undefined;
}

/**
 * Issue a session for room `rid`: cookie, or the `x-flowgate-session` header for native/header sessions.
 * `over` replaces the room's validity/mode (the short `rt=timeout` session of a fail-open try-pass).
 */
async function issueSession(
  env: Env,
  rid: string,
  room: ConnectorRoomConfig,
  src: { qid: string; rt: AdmissionReason; idh?: string },
  via: "cookie" | "header",
  over: { validityMin: number; mode: "f" | "s" } = {
    validityMin: room.sessionValidityMin,
    mode: room.sessionMode,
  },
): Promise<{ setCookies: string[]; responseHeaders: ResponseHeaders }> {
  const value = await env.crypto.formatSessionCookie(
    {
      rid,
      qid: src.qid,
      iat: env.ctx.nowSec,
      sv: over.validityMin,
      sm: over.mode,
      rt: src.rt,
      ...(src.idh ? { idh: src.idh } : {}),
    },
    env.keys.activeKid,
    env.keys.activeKey,
  );
  if (via === "header") {
    return { setCookies: [], responseHeaders: { [HEADERS.session]: value } };
  }
  const cookie = serializeSetCookie(cookieName(rid), value, {
    domain: room.cookieDomain,
    maxAgeSec: over.validityMin * 60,
  });
  return { setCookies: [cookie], responseHeaders: {} };
}

const pass = (
  s: { setCookies: string[]; responseHeaders: ResponseHeaders } = {
    setCookies: [],
    responseHeaders: {},
  },
  visitor?: FlowGateVisitor,
): Decision => ({ type: "pass", ...s, ...(visitor ? { visitor } : {}) });

/** The visitor behind a session; `qid` only when it is a real queue id (not `"timeout"`). */
const visitorOf = (
  rid: string,
  s: { qid: string; rt: AdmissionReason },
  via: "cookie" | "header",
): FlowGateVisitor => ({
  rid,
  ...(isRealQid(s.qid) ? { qid: s.qid } : {}),
  reason: s.rt,
  via,
});

/** Only a real queue admission may be exempted into a linked room, never a fail-open/dormant pass. */
const exemptionAllowed = (f: SessionCookieFields): boolean =>
  f.rt !== "timeout" && f.rt !== "safetynet";

/** Whole minutes left in a session (≥ 1: it was just accepted), so a derived session never outlives it. */
const remainingMinutes = (f: SessionCookieFields, nowSec: number): number =>
  Math.max(1, Math.floor((f.iat + f.sv * 60 - nowSec) / 60));

// ---------- queue ----------
/**
 * `#idt=<token>` for the queue page (wave 7, review #112): who the visitor is, signed with the
 * integration's active connector key. A URL fragment never reaches servers, CDNs or logs, and
 * the page removes it right after reading. Native apps send their own bearer JWT instead.
 */
async function identityFragment(env: Env, rid: string, room: ConnectorRoomConfig): Promise<string> {
  const sub = env.req.userId;
  if (!room.identityHandoff || !sub || env.native) return "";
  const token = await env.crypto.signIdentityHandoff({
    iid: env.ctx.snapshot.iid,
    kid: env.keys.activeKid,
    secret: env.keys.activeSecret,
    claims: {
      v: 1,
      rid,
      sub,
      iat: env.ctx.nowSec,
      exp: env.ctx.nowSec + IDENTITY_HANDOFF_TTL_SEC,
    },
  });
  return `#${IDENTITY_HANDOFF_FRAGMENT}=${token}`;
}

async function toQueue(
  env: Env,
  rid: string,
  room: ConnectorRoomConfig,
  layoutId?: string,
  locale?: "ar" | "en",
): Promise<Decision> {
  const ajaxHeader = env.req.headers[HEADERS.ajax];
  let target = env.cleanUrl;
  if (ajaxHeader && !env.native) {
    try {
      const a = new URL(ajaxHeader);
      if (a.protocol === "https:" || a.protocol === "http:") target = stripToken(a);
    } catch {
      // keep the request URL
    }
  }
  const qUrl =
    queueUrl(env.ctx.snapshot.queueBaseUrl, rid, target, {
      ...(layoutId ? { layoutId } : {}),
      ...(locale ? { locale } : {}),
    }) + (await identityFragment(env, rid, room));
  if (env.native) {
    // ASSUMPTION: the Front API lives on the same base URL as the queue page (doc 40 §4).
    const enqueueUrl = new URL(
      `/v1/rooms/${encodeURIComponent(rid)}/enqueue`,
      env.ctx.snapshot.queueBaseUrl,
    );
    return {
      type: "native-queue",
      status: 403,
      responseHeaders: { ...NO_STORE, [HEADERS.queue]: rid },
      body: { code: "QUEUE_REQUIRED", rid, enqueueUrl: enqueueUrl.toString() },
    };
  }
  if (ajaxHeader !== undefined) {
    return {
      type: "ajax-queue",
      status: 200,
      responseHeaders: {
        ...NO_STORE,
        [HEADERS.redirect]: qUrl,
        "access-control-expose-headers": HEADERS.redirect,
      },
    };
  }
  return {
    type: "redirect",
    status: 302,
    location: qUrl,
    setCookies: [],
    responseHeaders: { ...NO_STORE },
  };
}

// ---------- admission token ----------
type TokenOutcome = { ok: true; claims: AdmissionClaims } | { ok: false; reason: string };

async function checkToken(
  env: Env,
  rid: string,
  room: ConnectorRoomConfig,
  token: string,
): Promise<TokenOutcome> {
  let claims: AdmissionClaims;
  try {
    claims = await env.crypto.verifyJws<AdmissionClaims>(token, {
      typs: [JWS_TYP.admission],
      keys: env.ctx.admissionKeys,
      nowSec: env.ctx.nowSec,
    });
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : "invalid" };
  }
  if (claims.rid !== rid) return { ok: false, reason: "rid_mismatch" };
  try {
    const tgt = new URL(claims.tgt);
    const cur = new URL(env.cleanUrl);
    if (tgt.origin !== cur.origin || tgt.pathname !== cur.pathname) {
      return { ok: false, reason: "target_mismatch" };
    }
  } catch {
    return { ok: false, reason: "target_invalid" };
  }
  if (room.identityRequired) {
    if (!env.req.userId) return { ok: false, reason: "identity_missing" };
    if (claims.idh !== (await env.crypto.hashIdentity(env.ctx.pepper, env.req.userId))) {
      return { ok: false, reason: "identity_mismatch" };
    }
  }
  if (room.singleUseAdmission) {
    const r = await env.ctx.frontApi.consume(claims.jti, rid);
    if (r === "already_used") return { ok: false, reason: "already_used" };
    if (r !== "ok") {
      if (r === "forbidden" || r === "unauthorized") {
        // Misconfiguration (keys / integration not allowed for this room): shout, then apply the
        // room's consume fail policy exactly like an outage.
        env.ctx.onEvent?.({
          type: "front_api_config_error",
          op: "consume",
          status: r === "forbidden" ? 403 : 401,
          rid,
        });
      }
      if (room.consumeFailPolicy === "closed") {
        env.ctx.onEvent?.({ type: "consume_failed_closed", rid, jti: claims.jti });
        return { ok: false, reason: "consume_unavailable" };
      }
      env.ctx.onEvent?.({ type: "consume_failed_open", rid, jti: claims.jti });
    }
  }
  return { ok: true, claims };
}

// ---------- actions ----------
const detail = (decision: Decision, rid: string | undefined, reason: string): DecisionDetail => ({
  decision,
  ...(rid ? { rid } : {}),
  reason,
});

async function doQueue(
  env: Env,
  rid: string,
  layoutId?: string,
  locale?: "ar" | "en",
): Promise<DecisionDetail> {
  const { ctx, req } = env;
  const room = ctx.snapshot.rooms[rid];
  if (!room) {
    // A rule names a room the signed snapshot does not carry: a publish error. Never admit on it
    // (active rooms fail closed): the connector turns this into its 503 fail-closed response.
    ctx.onEvent?.({ type: "unknown_room", rid });
    throw new UnknownRoomError(rid);
  }
  if (!room.enabled) return detail(pass(), rid, "room_disabled");

  // 2. own session (cookie or x-flowgate-session)
  const own = await readSession(env, rid, room);
  if (own) {
    // A short rt=timeout session is never slid into a full-length one.
    if (room.sessionMode === "s" && own.fields.rt !== "timeout") {
      const d = pass(
        await issueSession(env, rid, room, { ...own.fields, rt: own.fields.rt }, own.via),
        visitorOf(rid, own.fields, own.via),
      );
      return detail(d, rid, "session");
    }
    return detail(pass(undefined, visitorOf(rid, own.fields, own.via)), rid, "session");
  }

  // 3. linked rooms (Review H9)
  for (const linked of room.linkedRoomIds) {
    const lroom = ctx.snapshot.rooms[linked] ?? room;
    const s = await readSession(env, linked, lroom);
    if (!s || !exemptionAllowed(s.fields)) continue;
    // The linked-room cookie was checked against room A's identity rule; room B has its own.
    if (!(await identityOk(env, room, s.fields.idh))) continue;
    const issued = await issueSession(
      env,
      rid,
      room,
      { qid: s.fields.qid, rt: EXEMPT_REASON, idh: s.fields.idh },
      s.via,
      {
        validityMin: Math.min(room.sessionValidityMin, remainingMinutes(s.fields, ctx.nowSec)),
        mode: room.sessionMode,
      },
    );
    const visitor = visitorOf(rid, { qid: s.fields.qid, rt: EXEMPT_REASON }, s.via);
    return detail(pass(issued, visitor), rid, "session_linked");
  }

  // 4. admission token
  let reason = "no_session";
  const token = readToken(req, env.url);
  if (token) {
    const out = await checkToken(env, rid, room, token);
    if (out.ok) {
      const via = env.native ? "header" : "cookie";
      const issued = await issueSession(
        env,
        rid,
        room,
        { qid: out.claims.qid, rt: out.claims.rt, idh: out.claims.idh },
        via,
      );
      if (req.isNavigation && env.url.searchParams.has(QUERY_TOKEN)) {
        return detail(
          {
            type: "redirect",
            status: 302,
            location: env.cleanUrl,
            setCookies: issued.setCookies,
            responseHeaders: { ...NO_STORE, ...issued.responseHeaders },
          },
          rid,
          "token_accepted",
        );
      }
      return detail(
        pass(issued, visitorOf(rid, { qid: out.claims.qid, rt: out.claims.rt }, via)),
        rid,
        "token_accepted",
      );
    }
    ctx.onEvent?.({ type: "token_rejected", rid, reason: out.reason });
    reason = `token_rejected:${out.reason}`;
  }

  // 5. safety net: dormant rooms pass visitors without a session through try-pass
  if (room.mode === "safety_net" && room.safetyNet) {
    const d = await safetyNetTryPass(env, rid, room, room.safetyNet, layoutId, locale);
    if (d) return d;
  }

  // 6. queue
  return detail(await toQueue(env, rid, room, layoutId, locale), rid, reason);
}

// ---------- safety net (doc 30 §4.7, §4.8, §5.4) ----------
/** `rt=timeout` sessions carry no queue item; a fixed qid keeps the conformance vectors deterministic. */
const TIMEOUT_QID = "timeout";

type SafetyNet = NonNullable<ConnectorRoomConfig["safetyNet"]>;

const hashIp = async (env: Env): Promise<string> => {
  try {
    return env.req.ip ? await env.crypto.hashIpPrefix(env.ctx.pepper, env.req.ip) : "unknown";
  } catch {
    return "unknown";
  }
};

/** The try-pass admission token is never exposed to the visitor; check authenticity and scope anyway. */
async function verifyTryPassToken(
  env: Env,
  rid: string,
  token: string,
): Promise<AdmissionClaims | null> {
  try {
    const c = await env.crypto.verifyJws<AdmissionClaims>(token, {
      typs: [JWS_TYP.admission],
      keys: env.ctx.admissionKeys,
      nowSec: env.ctx.nowSec,
    });
    return c.rid === rid && c.rt === "safetynet" ? c : null;
  } catch {
    return null;
  }
}

/**
 * Safety-net room, visitor without a valid session. Returns null when try-pass does not apply (the
 * caller queues): identity-required rooms cannot pass an unidentified visitor.
 */
async function safetyNetTryPass(
  env: Env,
  rid: string,
  room: ConnectorRoomConfig,
  sn: SafetyNet,
  layoutId?: string,
  locale?: "ar" | "en",
): Promise<DecisionDetail | null> {
  const { ctx, req } = env;
  if (room.identityRequired && !req.userId) return null;
  // Shadow mode never calls the Front API: report what enforce mode would do.
  if (ctx.shadow) return detail(pass(), rid, "would_try_pass");

  const idh = req.userId ? await env.crypto.hashIdentity(ctx.pepper, req.userId) : undefined;
  const body: TryPassRequest = {
    clientIpHash: await hashIp(env),
    ua: (req.headers["user-agent"] ?? "").slice(0, 256),
    url: env.cleanUrl,
    ...(idh ? { idh } : {}),
  };
  const via = env.native ? "header" : "cookie";
  const out = await ctx.frontApi.tryPass(rid, body, sn.tryPassTimeoutMs);
  if (out.kind === "pass" || out.kind === "queue")
    ctx.tryPassMemory?.set(rid, out.kind, ctx.nowSec);
  let failure: string;
  if (out.kind === "pass") {
    const claims = await verifyTryPassToken(env, rid, out.admissionToken);
    if (claims) {
      const issued = await issueSession(
        env,
        rid,
        room,
        { qid: claims.qid, rt: claims.rt, idh },
        via,
      );
      return detail(
        pass(issued, visitorOf(rid, { qid: claims.qid, rt: claims.rt }, via)),
        rid,
        "try_pass_pass",
      );
    }
    failure = "bad_token";
  } else if (out.kind === "queue") {
    // The connector builds the queue URL itself (it knows the rule's layout and locale).
    return detail(await toQueue(env, rid, room, layoutId, locale), rid, "try_pass_queue");
  } else {
    failure = out.status ? `${out.reason}:${out.status}` : out.reason;
    if (out.status === 401 || out.status === 403) {
      ctx.onEvent?.({ type: "front_api_config_error", op: "try-pass", status: out.status, rid });
    }
  }
  // Review H1: only "no HTTP response" (timeout / network) may fail open. Any HTTP answer other
  // than a well-formed 200 means the Front API decided or is degraded: fail closed for this
  // request. toQueue handles every request kind (navigation, AJAX, native), so the visitor is
  // queued rather than passed; a blanket 503 is reserved for `timeoutPolicy: "closed"`.
  // (A pass with an unverifiable token counts as a bad response.)
  const noResponse = out.kind === "error" && (out.reason === "timeout" || out.reason === "network");
  if (!noResponse) {
    ctx.onEvent?.({ type: "try_pass_fail_closed", rid, reason: failure, why: "http_response" });
    return detail(await toQueue(env, rid, room, layoutId, locale), rid, "try_pass_http_closed");
  }
  // The room was just answered "queue": it is active, so a silent Front API must not open it.
  const last = ctx.tryPassMemory?.get(rid);
  if (
    sn.timeoutPolicy === "open" &&
    last?.answer === "queue" &&
    ctx.nowSec - last.atSec >= 0 &&
    ctx.nowSec - last.atSec <= TRY_PASS_ACTIVE_MEMORY_SEC
  ) {
    ctx.onEvent?.({ type: "try_pass_fail_closed", rid, reason: failure, why: "recent_queue" });
    return detail(
      await toQueue(env, rid, room, layoutId, locale),
      rid,
      "try_pass_recent_queue_closed",
    );
  }
  // The only fail-open path (dormant safety net, no response): the room's timeoutPolicy decides.
  ctx.onEvent?.({ type: "try_pass_failed", rid, reason: failure, policy: sn.timeoutPolicy });
  if (sn.timeoutPolicy === "closed") {
    return detail({ type: "fail-closed" }, rid, "try_pass_timeout_closed");
  }
  const issued = await issueSession(env, rid, room, { qid: TIMEOUT_QID, rt: "timeout", idh }, via, {
    validityMin: sn.timeoutSessionMin,
    mode: "f",
  });
  return detail(
    pass(issued, visitorOf(rid, { qid: TIMEOUT_QID, rt: "timeout" }, via)),
    rid,
    "try_pass_timeout_open",
  );
}

async function doCancel(env: Env, rid: string): Promise<DecisionDetail> {
  const room = env.ctx.snapshot.rooms[rid];
  if (!room) {
    env.ctx.onEvent?.({ type: "unknown_room", rid });
    return detail({ type: "ignore" }, rid, "unknown_room");
  }
  const s = await readSession(env, rid, room);
  // Safety-net sessions (rt safetynet/timeout) have no queue item to complete.
  if (s && s.fields.rt !== "safetynet" && s.fields.rt !== "timeout") {
    const ok = await env.ctx.frontApi.cancel(rid, s.fields.qid);
    if (!ok) env.ctx.onEvent?.({ type: "cancel_failed", rid, qid: s.fields.qid });
  }
  return detail(
    {
      type: "cancel",
      setCookies: [clearCookie(cookieName(rid), room.cookieDomain)],
      responseHeaders: {},
    },
    rid,
    s ? "cancel" : "cancel_no_session",
  );
}

/**
 * Like {@link decide} but also reports the room and a stable reason label (for shadow mode and
 * metrics). Pure apart from the injected ports.
 */
export async function decideDetailed(
  req: ConnectorRequest,
  ctx: ConnectorContext,
): Promise<DecisionDetail> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return detail({ type: "ignore" }, undefined, "bad_url");
  }
  const rule = matchRule(compiledFor(ctx), {
    url: req.url,
    path: url.pathname,
    host: url.host,
    headers: req.headers,
    cookies: req.cookies,
  });
  if (!rule) return detail({ type: "ignore" }, undefined, "no_rule");
  if (rule.action.type === "ignore") return detail({ type: "ignore" }, undefined, "ignore_rule");

  const env: Env = {
    req,
    ctx,
    crypto: ctx.crypto ?? defaultCrypto,
    url,
    cleanUrl: stripToken(url),
    keys: buildKeys(ctx),
    native: req.headers[NATIVE_CLIENT_HEADER] === NATIVE_CLIENT_VALUE,
  };
  const { rid, layoutId, locale } = rule.action;
  return rule.action.type === "cancel" ? doCancel(env, rid) : doQueue(env, rid, layoutId, locale);
}

/** Decide what the host app must do with this request. Pure apart from the injected ports. */
export async function decide(req: ConnectorRequest, ctx: ConnectorContext): Promise<Decision> {
  return (await decideDetailed(req, ctx)).decision;
}

/** A rule points at a room missing from the integration snapshot (fails closed). */
export class UnknownRoomError extends Error {
  constructor(public readonly rid: string) {
    super(`rule references room "${rid}" missing from the integration snapshot`);
    this.name = "UnknownRoomError";
  }
}
