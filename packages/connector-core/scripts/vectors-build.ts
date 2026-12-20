import {
  type AdmissionClaims,
  type AdmissionReason,
  b64uEncode,
  type ConnectorRoomConfig,
  cookieName,
  HEADERS,
  type IntegrationConfigSnapshot,
  type IntegrationRule,
  queueUrl,
} from "@flowgate/protocol";
import {
  ed25519FromSeed,
  formatSessionCookie,
  hashIdentity,
  jwks,
  signAdmission,
} from "@flowgate/protocol/node";

const fill = (start: number, n = 32): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

const NOW = 1_800_000_200;
const BASE = "https://tazkarti.com";
const QBASE = "https://queue.tazkarti.com";
const DOMAIN = ".tazkarti.com";

const signing = ed25519FromSeed(fill(0x01), "k-2026-01");
const rotated = ed25519FromSeed(fill(0x41), "k-2026-02");
const stranger = ed25519FromSeed(fill(0x61), "k-2026-01"); // same kid, different key
const pepper = fill(0xd0);
const ik1 = fill(0xc0);
const ik0 = fill(0xc8);
const ikStranger = fill(0xe8);

const room = (over: Partial<ConnectorRoomConfig> & { rid: string }): ConnectorRoomConfig => ({
  enabled: true,
  mode: "scheduled",
  sessionValidityMin: 20,
  sessionMode: "f",
  cookieDomain: DOMAIN,
  singleUseAdmission: false,
  consumeFailPolicy: "open",
  identityRequired: false,
  linkedRoomIds: [],
  safetyNet: null,
  ...over,
});

const part = (
  validator: "url" | "path" | "host" | "cookie" | "header" | "user-agent",
  operator: "equals" | "contains" | "starts-with" | "ends-with" | "regex" | "exists",
  values: string[],
  extra: { name?: string; negate?: boolean; ignoreCase?: boolean } = {},
) => ({
  validator,
  operator,
  values,
  negate: extra.negate ?? false,
  ignoreCase: extra.ignoreCase ?? false,
  ...(extra.name ? { name: extra.name } : {}),
});
const one = (p: ReturnType<typeof part>) => [{ logic: "and" as const, parts: [p] }];
const prefixRule = (
  name: string,
  prefix: string,
  action: IntegrationRule["action"],
): IntegrationRule => ({
  name,
  triggers: one(part("path", "starts-with", [prefix])),
  action,
});

const snapshot: IntegrationConfigSnapshot = {
  v: 1,
  iid: "tz-web",
  version: 7,
  queueBaseUrl: QBASE,
  publishedAt: "2026-12-01T00:00:00Z",
  rooms: Object.fromEntries(
    [
      room({ rid: "match-1" }),
      room({ rid: "match-sliding", sessionMode: "s" }),
      room({ rid: "match-single", singleUseAdmission: true, consumeFailPolicy: "closed" }),
      room({ rid: "match-single-open", singleUseAdmission: true, consumeFailPolicy: "open" }),
      room({ rid: "match-ident", identityRequired: true }),
      room({ rid: "match-linked", linkedRoomIds: ["match-1"] }),
      room({ rid: "match-disabled", enabled: false }),
      room({ rid: "match-safety", mode: "safety_net" }),
    ].map((r) => [r.rid, r]),
  ),
  rules: [
    {
      name: "bots",
      triggers: one(part("user-agent", "contains", ["googlebot"], { ignoreCase: true })),
      action: { type: "ignore", rid: "match-1" },
    },
    prefixRule("static", "/static/", { type: "ignore", rid: "match-1" }),
    {
      name: "evil-regex",
      triggers: one(part("path", "regex", ["^/evil/(a+)+$"])),
      action: { type: "queue", rid: "match-1" },
    },
    prefixRule("done", "/order/done", { type: "cancel", rid: "match-1" }),
    prefixRule("m1-ar", "/m1-ar/", {
      type: "queue",
      rid: "match-1",
      layoutId: "ahly",
      locale: "ar",
    }),
    prefixRule("m1", "/m1/", { type: "queue", rid: "match-1" }),
    prefixRule("sliding", "/sliding/", { type: "queue", rid: "match-sliding" }),
    prefixRule("single", "/single/", { type: "queue", rid: "match-single" }),
    prefixRule("single-open", "/single-open/", { type: "queue", rid: "match-single-open" }),
    prefixRule("ident", "/ident/", { type: "queue", rid: "match-ident" }),
    prefixRule("linked", "/linked/", { type: "queue", rid: "match-linked" }),
    prefixRule("disabled", "/disabled/", { type: "queue", rid: "match-disabled" }),
    prefixRule("safety", "/safety/", { type: "queue", rid: "match-safety" }),
    {
      name: "items-regex",
      triggers: one(part("path", "regex", ["^/ITEM/\\d+$"], { ignoreCase: true })),
      action: { type: "queue", rid: "match-1" },
    },
    {
      name: "api",
      triggers: [
        {
          logic: "and",
          parts: [
            part("host", "equals", ["api.tazkarti.com"]),
            part("header", "exists", [], { name: "X-Api-Key" }),
          ],
        },
      ],
      action: { type: "queue", rid: "match-1" },
    },
    {
      name: "gated-non-staff",
      triggers: [
        {
          logic: "and",
          parts: [
            part("path", "starts-with", ["/gated"]),
            part("cookie", "exists", [], { name: "staff", negate: true }),
          ],
        },
      ],
      action: { type: "queue", rid: "match-1" },
    },
    {
      name: "either",
      triggers: [
        {
          logic: "or",
          parts: [part("path", "ends-with", ["/tickets"]), part("url", "contains", ["?promo=vip"])],
        },
      ],
      action: { type: "queue", rid: "match-1" },
    },
  ],
};

// ---------- helpers that build expectations independently of the engine ----------
const cookieValue = (
  rid: string,
  o: {
    qid?: string;
    iat?: number;
    sv?: number;
    sm?: "f" | "s";
    rt?: AdmissionReason;
    idh?: string;
    kid?: string;
    key?: Uint8Array;
  } = {},
) =>
  formatSessionCookie(
    {
      rid,
      qid: o.qid ?? "qid-1",
      iat: o.iat ?? NOW - 60,
      sv: o.sv ?? 20,
      sm: o.sm ?? "f",
      rt: o.rt ?? "queue",
      ...(o.idh ? { idh: o.idh } : {}),
    },
    o.kid ?? "ik-1",
    o.key ?? ik1,
  );

const setCookie = (rid: string, value: string) =>
  `${cookieName(rid)}=${value}; Path=/; Max-Age=1200; Domain=${DOMAIN}; Secure; HttpOnly; SameSite=Lax`;
const clearSetCookie = (rid: string) =>
  `${cookieName(rid)}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=${DOMAIN}; Secure; HttpOnly; SameSite=Lax`;
const issued = (rid: string, o: Parameters<typeof cookieValue>[1] = {}) =>
  cookieValue(rid, { iat: NOW, ...o });

let jtiN = 0;
const token = (
  rid: string,
  tgt: string,
  o: Partial<AdmissionClaims> & { signer?: typeof signing } = {},
) => {
  const { signer, ...claims } = o;
  const s = signer ?? signing;
  const c: AdmissionClaims = {
    rid,
    qid: "qid-1",
    rt: "queue",
    iat: NOW - 100,
    exp: NOW + 20,
    tgt,
    sv: 20,
    sm: "f",
    jti: b64uEncode(fill(0x10 + jtiN++, 16)),
    ...claims,
  };
  return { claims: c, jws: signAdmission(c, { kid: s.kid, privateKey: s.privateKey }) };
};

const NO_STORE = { "cache-control": "no-store" };
const nav = (url: string, extra: Partial<VectorRequest> = {}): VectorRequest => ({
  method: "GET",
  url,
  headers: { accept: "text/html" },
  cookies: {},
  isNavigation: true,
  ...extra,
});
const api = (url: string, extra: Partial<VectorRequest> = {}): VectorRequest => ({
  method: "GET",
  url,
  headers: { accept: "application/json" },
  cookies: {},
  isNavigation: false,
  ...extra,
});

interface VectorRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  cookies: Record<string, string>;
  userId?: string;
  isNavigation: boolean;
}
interface Case {
  name: string;
  request: VectorRequest;
  ports?: { consume?: "ok" | "already_used" | "unavailable"; cancel?: boolean };
  expect: {
    decision: unknown;
    consumed?: string[];
    cancelled?: Array<{ rid: string; qid: string }>;
  };
}

const toQueue = (
  rid: string,
  target: string,
  o: { layoutId?: string; locale?: "ar" | "en" } = {},
) => queueUrl(QBASE, rid, target, o);
const redirectQueue = (rid: string, target: string, o = {}) => ({
  type: "redirect",
  status: 302,
  location: toQueue(rid, target, o),
  setCookies: [],
  responseHeaders: NO_STORE,
});
const PASS = { type: "pass", setCookies: [], responseHeaders: {} };
const IGNORE = { type: "ignore" };

export function buildVectors() {
  jtiN = 0;
  const M1 = `${BASE}/m1/book`;
  const cookies = (rid: string, value: string) => ({ [cookieName(rid)]: value });
  const idh = hashIdentity(pepper, "user-42");
  const cases: Case[] = [];
  const add = (c: Case) => cases.push(c);

  // --- rule matching ---
  add({
    name: "no rule matches → ignore",
    request: nav(`${BASE}/about`),
    expect: { decision: IGNORE },
  });
  add({
    name: "ignore action (static prefix)",
    request: nav(`${BASE}/static/app.js`),
    expect: { decision: IGNORE },
  });
  add({
    name: "user-agent trigger (ignoreCase) ignores bots",
    request: nav(M1, { headers: { accept: "text/html", "user-agent": "Mozilla Googlebot/2.1" } }),
    expect: { decision: IGNORE },
  });
  add({
    name: "rule with nested-quantifier regex is skipped; falls through to ignore",
    request: nav(`${BASE}/evil/aaaa`),
    expect: { decision: IGNORE },
  });
  add({
    name: "regex rule with ignoreCase",
    request: nav(`${BASE}/item/123`),
    expect: { decision: redirectQueue("match-1", `${BASE}/item/123`) },
  });
  add({
    name: "regex rule does not match non-digits",
    request: nav(`${BASE}/item/abc`),
    expect: { decision: IGNORE },
  });
  add({
    name: "host AND header-exists trigger",
    request: api("https://api.tazkarti.com/v1/x", {
      headers: { "x-api-key": "k", accept: "application/json" },
    }),
    expect: { decision: redirectQueue("match-1", "https://api.tazkarti.com/v1/x") },
  });
  add({
    name: "host AND header-exists trigger: header missing → ignore",
    request: api("https://api.tazkarti.com/v1/x"),
    expect: { decision: IGNORE },
  });
  add({
    name: "negated cookie-exists: no staff cookie → queue",
    request: nav(`${BASE}/gated/area`),
    expect: { decision: redirectQueue("match-1", `${BASE}/gated/area`) },
  });
  add({
    name: "negated cookie-exists: staff cookie → ignore",
    request: nav(`${BASE}/gated/area`, { cookies: { staff: "1" } }),
    expect: { decision: IGNORE },
  });
  add({
    name: "OR trigger: path ends-with",
    request: nav(`${BASE}/foo/tickets`),
    expect: { decision: redirectQueue("match-1", `${BASE}/foo/tickets`) },
  });
  add({
    name: "OR trigger: url contains",
    request: nav(`${BASE}/foo?promo=vip`),
    expect: { decision: redirectQueue("match-1", `${BASE}/foo?promo=vip`) },
  });

  // --- queue by request type ---
  add({
    name: "navigation without session → redirect to queue",
    request: nav(M1),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  add({
    name: "layout and locale are passed to the queue URL",
    request: nav(`${BASE}/m1-ar/book?x=1`),
    expect: {
      decision: redirectQueue("match-1", `${BASE}/m1-ar/book?x=1`, {
        layoutId: "ahly",
        locale: "ar",
      }),
    },
  });
  add({
    name: "AJAX request → 200 + x-flowgate-redirect (target from x-flowgate-ajax)",
    request: api(`${BASE}/m1/api/seats`, {
      headers: { accept: "application/json", [HEADERS.ajax]: `${BASE}/m1/page` },
    }),
    expect: {
      decision: {
        type: "ajax-queue",
        status: 200,
        responseHeaders: {
          ...NO_STORE,
          [HEADERS.redirect]: toQueue("match-1", `${BASE}/m1/page`),
          "access-control-expose-headers": HEADERS.redirect,
        },
      },
    },
  });
  add({
    name: "native client → 403 QUEUE_REQUIRED",
    request: api(`${BASE}/m1/api/seats`, {
      headers: { accept: "application/json", "x-flowgate-client": "native" },
    }),
    expect: {
      decision: {
        type: "native-queue",
        status: 403,
        responseHeaders: { ...NO_STORE, [HEADERS.queue]: "match-1" },
        body: {
          code: "QUEUE_REQUIRED",
          rid: "match-1",
          enqueueUrl: `${QBASE}/v1/rooms/match-1/enqueue`,
        },
      },
    },
  });
  add({
    name: "non-navigation non-ajax non-native request → redirect",
    request: api(`${BASE}/m1/api/seats`),
    expect: { decision: redirectQueue("match-1", `${BASE}/m1/api/seats`) },
  });

  // --- sessions ---
  add({
    name: "valid session cookie passes",
    request: nav(M1, { cookies: cookies("match-1", cookieValue("match-1")) }),
    expect: { decision: PASS },
  });
  add({
    name: "expired session cookie → queue",
    request: nav(M1, {
      cookies: cookies("match-1", cookieValue("match-1", { iat: NOW - 20 * 60 - 1 })),
    }),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  add({
    name: "cookie signed with an unknown key → queue",
    request: nav(M1, {
      cookies: cookies("match-1", cookieValue("match-1", { key: ikStranger })),
    }),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  add({
    name: "tampered cookie → queue",
    request: nav(M1, {
      cookies: cookies("match-1", cookieValue("match-1").replace("qid-1", "qid-2")),
    }),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  add({
    name: "cookie for another room does not pass",
    request: nav(M1, { cookies: cookies("match-1", cookieValue("match-sliding")) }),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  add({
    name: "session signed by a retired key still verifies",
    request: nav(M1, {
      cookies: cookies("match-1", cookieValue("match-1", { kid: "ik-0", key: ik0 })),
    }),
    expect: { decision: PASS },
  });
  add({
    name: "sliding session is re-issued on activity",
    request: nav(`${BASE}/sliding/x`, {
      cookies: cookies("match-sliding", cookieValue("match-sliding", { sm: "s", rt: "queue" })),
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [setCookie("match-sliding", issued("match-sliding", { sm: "s" }))],
        responseHeaders: {},
      },
    },
  });
  add({
    name: "x-flowgate-session header is accepted as a session",
    request: api(`${BASE}/m1/api/seats`, {
      headers: {
        accept: "application/json",
        "x-flowgate-client": "native",
        [HEADERS.session]: cookieValue("match-1"),
      },
    }),
    expect: { decision: PASS },
  });
  add({
    name: "linked room session passes and issues a cookie for this room",
    request: nav(`${BASE}/linked/x`, {
      cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-9" })),
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [
          setCookie("match-linked", issued("match-linked", { qid: "qid-9", rt: "exempt" })),
        ],
        responseHeaders: {},
      },
    },
  });
  add({
    name: "linked room without a session → queue",
    request: nav(`${BASE}/linked/x`),
    expect: { decision: redirectQueue("match-linked", `${BASE}/linked/x`) },
  });
  add({
    name: "disabled room passes without a cookie",
    request: nav(`${BASE}/disabled/x`),
    expect: { decision: PASS },
  });
  add({
    name: "safety_net mode is treated as scheduled (wave 3 TODO)",
    request: nav(`${BASE}/safety/x`),
    expect: { decision: redirectQueue("match-safety", `${BASE}/safety/x`) },
  });

  // --- admission tokens ---
  const t1 = token("match-1", M1);
  add({
    name: "valid token on navigation → cookie + redirect to the clean URL",
    request: nav(`${M1}?flowgate_token=${t1.jws}`),
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: M1,
        setCookies: [setCookie("match-1", issued("match-1"))],
        responseHeaders: NO_STORE,
      },
    },
  });
  const t2 = token("match-1", `${BASE}/m1/book`);
  add({
    name: "other query parameters survive token stripping",
    request: nav(`${BASE}/m1/book?a=1&flowgate_token=${t2.jws}&b=two%20words`),
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: `${BASE}/m1/book?a=1&b=two%20words`,
        setCookies: [setCookie("match-1", issued("match-1"))],
        responseHeaders: NO_STORE,
      },
    },
  });
  const t3 = token("match-1", `${BASE}/m1/api/seats`);
  add({
    name: "valid token on a non-navigation request → cookie + pass",
    request: api(`${BASE}/m1/api/seats?flowgate_token=${t3.jws}`),
    expect: {
      decision: {
        type: "pass",
        setCookies: [setCookie("match-1", issued("match-1"))],
        responseHeaders: {},
      },
    },
  });
  const t4 = token("match-1", `${BASE}/m1/api/seats`);
  add({
    name: "native token → pass with x-flowgate-session (no cookie)",
    request: api(`${BASE}/m1/api/seats`, {
      headers: {
        accept: "application/json",
        "x-flowgate-client": "native",
        [HEADERS.token]: t4.jws,
      },
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [],
        responseHeaders: { [HEADERS.session]: issued("match-1") },
      },
    },
  });
  const tExpired = token("match-1", M1, { iat: NOW - 300, exp: NOW - 180 });
  add({
    name: "expired token → queue",
    request: nav(`${M1}?flowgate_token=${tExpired.jws}`),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  const tWrongRoom = token("match-sliding", M1);
  add({
    name: "token for another room → queue",
    request: nav(`${M1}?flowgate_token=${tWrongRoom.jws}`),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  const tWrongPath = token("match-1", `${BASE}/m1/other`);
  add({
    name: "token target path mismatch → queue",
    request: nav(`${M1}?flowgate_token=${tWrongPath.jws}`),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  const tWrongHost = token("match-1", "https://evil.example/m1/book");
  add({
    name: "token target origin mismatch → queue",
    request: nav(`${M1}?flowgate_token=${tWrongHost.jws}`),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  const tForged = token("match-1", M1, { signer: stranger });
  add({
    name: "token with a bad signature → queue",
    request: nav(`${M1}?flowgate_token=${tForged.jws}`),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  const tRotated = token("match-1", M1, { signer: rotated });
  add({
    name: "token signed by the rotated key (second JWKS key) passes",
    request: nav(`${M1}?flowgate_token=${tRotated.jws}`),
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: M1,
        setCookies: [setCookie("match-1", issued("match-1"))],
        responseHeaders: NO_STORE,
      },
    },
  });
  add({
    name: "garbage token → queue",
    request: nav(`${M1}?flowgate_token=not.a.jws`),
    expect: { decision: redirectQueue("match-1", M1) },
  });

  // --- single-use consume ---
  const S = `${BASE}/single/book`;
  const ts1 = token("match-single", S);
  add({
    name: "single-use: consume ok → cookie + redirect",
    request: nav(`${S}?flowgate_token=${ts1.jws}`),
    ports: { consume: "ok" },
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: S,
        setCookies: [setCookie("match-single", issued("match-single"))],
        responseHeaders: NO_STORE,
      },
      consumed: [ts1.claims.jti],
    },
  });
  const ts2 = token("match-single", S);
  add({
    name: "single-use: ALREADY_USED → queue",
    request: nav(`${S}?flowgate_token=${ts2.jws}`),
    ports: { consume: "already_used" },
    expect: { decision: redirectQueue("match-single", S), consumed: [ts2.claims.jti] },
  });
  const ts3 = token("match-single", S);
  add({
    name: "single-use: consume unavailable + closed policy → queue",
    request: nav(`${S}?flowgate_token=${ts3.jws}`),
    ports: { consume: "unavailable" },
    expect: { decision: redirectQueue("match-single", S), consumed: [ts3.claims.jti] },
  });
  const SO = `${BASE}/single-open/book`;
  const ts4 = token("match-single-open", SO);
  add({
    name: "single-use: consume unavailable + open policy → pass",
    request: nav(`${SO}?flowgate_token=${ts4.jws}`),
    ports: { consume: "unavailable" },
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: SO,
        setCookies: [setCookie("match-single-open", issued("match-single-open"))],
        responseHeaders: NO_STORE,
      },
      consumed: [ts4.claims.jti],
    },
  });
  const tNoConsume = token("match-single", S, { signer: stranger });
  add({
    name: "single-use: invalid token is never consumed",
    request: nav(`${S}?flowgate_token=${tNoConsume.jws}`),
    ports: { consume: "ok" },
    expect: { decision: redirectQueue("match-single", S), consumed: [] },
  });

  // --- identity ---
  const I = `${BASE}/ident/book`;
  const ti1 = token("match-ident", I, { idh });
  add({
    name: "identity required: matching user → pass",
    request: nav(`${I}?flowgate_token=${ti1.jws}`, { userId: "user-42" }),
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: I,
        setCookies: [setCookie("match-ident", issued("match-ident", { idh }))],
        responseHeaders: NO_STORE,
      },
    },
  });
  const ti2 = token("match-ident", I, { idh });
  add({
    name: "identity required: no user → queue",
    request: nav(`${I}?flowgate_token=${ti2.jws}`),
    expect: { decision: redirectQueue("match-ident", I) },
  });
  const ti3 = token("match-ident", I, { idh });
  add({
    name: "identity required: different user → queue",
    request: nav(`${I}?flowgate_token=${ti3.jws}`, { userId: "user-43" }),
    expect: { decision: redirectQueue("match-ident", I) },
  });
  const ti4 = token("match-ident", I);
  add({
    name: "identity required: token without idh → queue",
    request: nav(`${I}?flowgate_token=${ti4.jws}`, { userId: "user-42" }),
    expect: { decision: redirectQueue("match-ident", I) },
  });
  add({
    name: "identity required: session of another user → queue",
    request: nav(I, {
      userId: "user-43",
      cookies: cookies("match-ident", cookieValue("match-ident", { idh })),
    }),
    expect: { decision: redirectQueue("match-ident", I) },
  });
  add({
    name: "identity required: session of the same user passes",
    request: nav(I, {
      userId: "user-42",
      cookies: cookies("match-ident", cookieValue("match-ident", { idh })),
    }),
    expect: { decision: PASS },
  });

  // --- cancel ---
  const D = `${BASE}/order/done`;
  add({
    name: "cancel with a session: cancel port called, cookie cleared",
    request: nav(D, { cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-5" })) }),
    expect: {
      decision: { type: "cancel", setCookies: [clearSetCookie("match-1")], responseHeaders: {} },
      cancelled: [{ rid: "match-1", qid: "qid-5" }],
    },
  });
  add({
    name: "cancel without a session: no port call, cookie cleared",
    request: nav(D),
    expect: {
      decision: { type: "cancel", setCookies: [clearSetCookie("match-1")], responseHeaders: {} },
      cancelled: [],
    },
  });
  add({
    name: "cancel port failure does not block the request",
    request: nav(D, { cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-6" })) }),
    ports: { cancel: false },
    expect: {
      decision: { type: "cancel", setCookies: [clearSetCookie("match-1")], responseHeaders: {} },
      cancelled: [{ rid: "match-1", qid: "qid-6" }],
    },
  });

  return {
    description:
      "FlowGate connector-core decision conformance vectors. Generated by scripts/gen-vectors.ts. Do not edit by hand. Adapters (NGINX, Workers) must produce the same decision for each case.",
    nowSec: NOW,
    keys: {
      admission: {
        jwks: jwks([signing, rotated]),
      },
      integrationKeys: [
        { kid: "ik-1", secret: b64uEncode(ik1), status: "active" },
        { kid: "ik-0", secret: b64uEncode(ik0), status: "retired" },
      ],
      pepperHex: hex(pepper),
    },
    snapshot,
    cases,
  };
}
