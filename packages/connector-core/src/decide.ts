import {
  type AdmissionClaims,
  type AdmissionReason,
  b64uDecode,
  type ConnectorRoomConfig,
  cookieName,
  HEADERS,
  QUERY_TOKEN,
  queueUrl,
} from "@flowgate/protocol";
import {
  formatSessionCookie,
  hashIdentity,
  parseSessionCookie,
  type SessionCookieFields,
  verifyAdmission,
} from "@flowgate/protocol/node";
import { clearCookie, serializeSetCookie } from "./cookie.ts";
import { type CompiledRules, compileRules, matchRule } from "./matcher.ts";
import {
  type ConnectorContext,
  type ConnectorRequest,
  type Decision,
  NATIVE_CLIENT_HEADER,
  NATIVE_CLIENT_VALUE,
  type ResponseHeaders,
} from "./types.ts";

const NO_STORE = { "cache-control": "no-store" } as const;

/**
 * CONTRACT GAP: the linked-room exemption is `rt=exempt` in doc 40 §4, but `AdmissionReason`
 * has no "exempt" and the session cookie parser rejects unknown reasons. "bypass" is used.
 */
const EXEMPT_REASON: AdmissionReason = "bypass";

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
  verify: Map<string, Uint8Array>;
}
function buildKeys(ctx: ConnectorContext): Keys {
  const verify = new Map<string, Uint8Array>();
  let active: { kid: string; key: Uint8Array } | undefined;
  for (const s of ctx.integrationKeys) {
    const key = b64uDecode(s.secret);
    verify.set(s.kid, key);
    if (s.status === "active") active = { kid: s.kid, key };
  }
  if (!active) throw new Error("integrationKeys has no active key");
  return { activeKid: active.kid, activeKey: active.key, verify };
}

interface Env {
  req: ConnectorRequest;
  ctx: ConnectorContext;
  url: URL;
  cleanUrl: string;
  keys: Keys;
  native: boolean;
}

interface Session {
  fields: SessionCookieFields;
  via: "cookie" | "header";
}

function identityOk(env: Env, room: ConnectorRoomConfig, idh: string | undefined): boolean {
  if (!room.identityRequired) return true;
  if (!env.req.userId || !idh) return false;
  return idh === hashIdentity(env.ctx.pepper, env.req.userId);
}

function readSession(env: Env, rid: string, room: ConnectorRoomConfig): Session | undefined {
  const candidates: Array<[string | undefined, Session["via"]]> = [
    [env.req.cookies[cookieName(rid)], "cookie"],
    [env.req.headers[HEADERS.session], "header"],
  ];
  for (const [value, via] of candidates) {
    if (!value) continue;
    const r = parseSessionCookie(value, env.keys.verify, env.ctx.nowSec);
    if (r.ok && r.fields.rid === rid && identityOk(env, room, r.fields.idh)) {
      return { fields: r.fields, via };
    }
  }
  return undefined;
}

/** Issue a session for room `rid`: cookie, or the `x-flowgate-session` header for native/header sessions. */
function issueSession(
  env: Env,
  rid: string,
  room: ConnectorRoomConfig,
  src: { qid: string; rt: AdmissionReason; idh?: string },
  via: "cookie" | "header",
): { setCookies: string[]; responseHeaders: ResponseHeaders } {
  const value = formatSessionCookie(
    {
      rid,
      qid: src.qid,
      iat: env.ctx.nowSec,
      sv: room.sessionValidityMin,
      sm: room.sessionMode,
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
    maxAgeSec: room.sessionValidityMin * 60,
  });
  return { setCookies: [cookie], responseHeaders: {} };
}

const pass = (
  s: { setCookies: string[]; responseHeaders: ResponseHeaders } = {
    setCookies: [],
    responseHeaders: {},
  },
): Decision => ({ type: "pass", ...s });

// ---------- queue ----------
function toQueue(env: Env, rid: string, layoutId?: string, locale?: "ar" | "en"): Decision {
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
  const qUrl = queueUrl(env.ctx.snapshot.queueBaseUrl, rid, target, {
    ...(layoutId ? { layoutId } : {}),
    ...(locale ? { locale } : {}),
  });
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
    claims = verifyAdmission(token, { keys: env.ctx.admissionKeys, nowSec: env.ctx.nowSec });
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
    if (claims.idh !== hashIdentity(env.ctx.pepper, env.req.userId)) {
      return { ok: false, reason: "identity_mismatch" };
    }
  }
  if (room.singleUseAdmission) {
    const r = await env.ctx.frontApi.consume(claims.jti, rid);
    if (r === "already_used") return { ok: false, reason: "already_used" };
    if (r === "unavailable") {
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
async function doQueue(
  env: Env,
  rid: string,
  layoutId?: string,
  locale?: "ar" | "en",
): Promise<Decision> {
  const { ctx, req } = env;
  const room = ctx.snapshot.rooms[rid];
  if (!room) {
    ctx.onEvent?.({ type: "unknown_room", rid });
    return { type: "ignore" };
  }
  if (!room.enabled) return pass();
  if (room.mode === "safety_net") {
    // TODO(wave3): try-pass safety-net behaviour. Until then treated as `scheduled`.
    ctx.onEvent?.({ type: "safety_net_not_implemented", rid });
  }

  // 2. own session (cookie or x-flowgate-session)
  const own = readSession(env, rid, room);
  if (own) {
    if (room.sessionMode === "s") {
      return pass(issueSession(env, rid, room, { ...own.fields, rt: own.fields.rt }, own.via));
    }
    return pass();
  }

  // 3. linked rooms
  for (const linked of room.linkedRoomIds) {
    const lroom = ctx.snapshot.rooms[linked] ?? room;
    const s = readSession(env, linked, lroom);
    if (s) {
      return pass(
        issueSession(
          env,
          rid,
          room,
          { qid: s.fields.qid, rt: EXEMPT_REASON, idh: s.fields.idh },
          s.via,
        ),
      );
    }
  }

  // 4. admission token
  const token = readToken(req, env.url);
  if (token) {
    const out = await checkToken(env, rid, room, token);
    if (out.ok) {
      const via = env.native ? "header" : "cookie";
      const issued = issueSession(
        env,
        rid,
        room,
        { qid: out.claims.qid, rt: out.claims.rt, idh: out.claims.idh },
        via,
      );
      if (req.isNavigation && env.url.searchParams.has(QUERY_TOKEN)) {
        return {
          type: "redirect",
          status: 302,
          location: env.cleanUrl,
          setCookies: issued.setCookies,
          responseHeaders: { ...NO_STORE, ...issued.responseHeaders },
        };
      }
      return pass(issued);
    }
    ctx.onEvent?.({ type: "token_rejected", rid, reason: out.reason });
  }

  // 5/6. queue
  return toQueue(env, rid, layoutId, locale);
}

async function doCancel(env: Env, rid: string): Promise<Decision> {
  const room = env.ctx.snapshot.rooms[rid];
  if (!room) {
    env.ctx.onEvent?.({ type: "unknown_room", rid });
    return { type: "ignore" };
  }
  const s = readSession(env, rid, room);
  if (s) {
    const ok = await env.ctx.frontApi.cancel(rid, s.fields.qid);
    if (!ok) env.ctx.onEvent?.({ type: "cancel_failed", rid, qid: s.fields.qid });
  }
  return {
    type: "cancel",
    setCookies: [clearCookie(cookieName(rid), room.cookieDomain)],
    responseHeaders: {},
  };
}

/** Decide what the host app must do with this request. Pure apart from the injected ports. */
export async function decide(req: ConnectorRequest, ctx: ConnectorContext): Promise<Decision> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return { type: "ignore" };
  }
  const rule = matchRule(compiledFor(ctx), {
    url: req.url,
    path: url.pathname,
    host: url.host,
    headers: req.headers,
    cookies: req.cookies,
  });
  if (!rule || rule.action.type === "ignore") return { type: "ignore" };

  const env: Env = {
    req,
    ctx,
    url,
    cleanUrl: stripToken(url),
    keys: buildKeys(ctx),
    native: req.headers[NATIVE_CLIENT_HEADER] === NATIVE_CLIENT_VALUE,
  };
  const { rid, layoutId, locale } = rule.action;
  return rule.action.type === "cancel" ? doCancel(env, rid) : doQueue(env, rid, layoutId, locale);
}
