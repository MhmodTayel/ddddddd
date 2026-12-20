import {
  type AdmissionClaims,
  type AdmissionReason,
  b64uEncode,
  type ConnectorRoomConfig,
  cookieName,
  HEADERS,
  IDENTITY_HANDOFF_FRAGMENT,
  type IdentityHandoffClaims,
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
  signIdentityHandoff,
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

const SAFETY_OPEN = { timeoutPolicy: "open", timeoutSessionMin: 3, tryPassTimeoutMs: 500 } as const;
const SAFETY_CLOSED = { ...SAFETY_OPEN, timeoutPolicy: "closed" } as const;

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
      room({ rid: "match-handoff", identityHandoff: true }),
      room({ rid: "match-handoff-req", identityRequired: true, identityHandoff: true }),
      room({ rid: "match-linked", linkedRoomIds: ["match-1"] }),
      room({ rid: "match-linked-ident", identityRequired: true, linkedRoomIds: ["match-1"] }),
      room({ rid: "match-linked-sn", linkedRoomIds: ["match-safety"] }),
      room({ rid: "match-disabled", enabled: false }),
      room({ rid: "match-safety", mode: "safety_net", safetyNet: SAFETY_OPEN }),
      room({ rid: "match-safety-closed", mode: "safety_net", safetyNet: SAFETY_CLOSED }),
      room({ rid: "match-safety-nocfg", mode: "safety_net" }),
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
    prefixRule("handoff", "/handoff/", { type: "queue", rid: "match-handoff" }),
    prefixRule("handoff-req", "/handoff-req/", { type: "queue", rid: "match-handoff-req" }),
    prefixRule("linked-ident", "/linked-ident/", { type: "queue", rid: "match-linked-ident" }),
    prefixRule("linked-sn", "/linked-sn/", { type: "queue", rid: "match-linked-sn" }),
    prefixRule("linked", "/linked/", { type: "queue", rid: "match-linked" }),
    prefixRule("disabled", "/disabled/", { type: "queue", rid: "match-disabled" }),
    prefixRule("safety-done", "/safety-done", { type: "cancel", rid: "match-safety" }),
    prefixRule("safety", "/safety/", { type: "queue", rid: "match-safety" }),
    prefixRule("safety-closed", "/safety-closed/", { type: "queue", rid: "match-safety-closed" }),
    prefixRule("safety-nocfg", "/safety-nocfg/", { type: "queue", rid: "match-safety-nocfg" }),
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

const vectorKeys = () => [
  { kid: "ik-1", secret: b64uEncode(ik1), status: "active" as const },
  { kid: "ik-0", secret: b64uEncode(ik0), status: "retired" as const },
];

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

const setCookie = (rid: string, value: string, maxAge = 1200) =>
  `${cookieName(rid)}=${value}; Path=/; Max-Age=${maxAge}; Domain=${DOMAIN}; Secure; HttpOnly; SameSite=Lax`;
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
  /** Only the core runner uses it (clientIpHash); adapters take the IP from the socket. */
  ip?: string;
  isNavigation: boolean;
}
/** What the Front API answers to `POST /v1/rooms/{rid}/try-pass` in a case. */
type TryPassPort =
  | { result: "pass"; admissionToken: string }
  | { result: "queue" }
  | { result: "timeout" }
  | { result: "http"; status: number }
  | { result: "network" }
  | { result: "bad_response" };
interface Case {
  name: string;
  request: VectorRequest;
  ports?: {
    consume?: "ok" | "already_used" | "unavailable";
    cancel?: boolean;
    tryPass?: TryPassPort;
  };
  /**
   * Review H1 connector memory preloaded before the request: the Front API answered `answer` for
   * `rid` `ageSec` seconds before `nowSec` (the runner calls `memory.set(rid, answer, nowSec - ageSec)`).
   */
  memory?: { rid: string; answer: "pass" | "queue"; ageSec: number };
  expect: {
    decision: unknown;
    consumed?: string[];
    cancelled?: Array<{ rid: string; qid: string }>;
    /** try-pass calls made (clientIpHash and the timeout are asserted by the core runner only). */
    tryPass?: Array<{ rid: string; url: string; ua: string; idh?: string }>;
    /**
     * `decision.visitor` of a pass (runners compare it separately and strip it from `decision`).
     * Absent = the pass carries no visitor. `qid` appears only for real queue ids (16-64 chars).
     */
    visitor?: { rid: string; qid?: string; reason: string; via: "cookie" | "header" };
  };
  /** Shadow mode never calls the Front API; set when its decision differs from enforce mode. */
  shadow?: { decision: string; reason: string };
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
          setCookie(
            "match-linked",
            issued("match-linked", { qid: "qid-9", rt: "exempt", sv: 19 }),
            1140,
          ),
        ],
        responseHeaders: {},
      },
    },
  });
  add({
    name: "linked room: B session is capped at A's remaining lifetime (A has 4 min left)",
    request: nav(`${BASE}/linked/x`, {
      cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-9", sv: 5 })),
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [
          setCookie(
            "match-linked",
            issued("match-linked", { qid: "qid-9", rt: "exempt", sv: 4 }),
            240,
          ),
        ],
        responseHeaders: {},
      },
    },
  });
  add({
    name: "linked room: B identity-required, A session without idh → queue",
    request: nav(`${BASE}/linked-ident/x`, {
      userId: "user-42",
      cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-9" })),
    }),
    expect: { decision: redirectQueue("match-linked-ident", `${BASE}/linked-ident/x`) },
  });
  add({
    name: "linked room: B identity-required, A session of another user → queue",
    request: nav(`${BASE}/linked-ident/x`, {
      userId: "user-43",
      cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-9", idh })),
    }),
    expect: { decision: redirectQueue("match-linked-ident", `${BASE}/linked-ident/x`) },
  });
  add({
    name: "linked room: B identity-required, A session of the same user passes",
    request: nav(`${BASE}/linked-ident/x`, {
      userId: "user-42",
      cookies: cookies("match-1", cookieValue("match-1", { qid: "qid-9", idh })),
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [
          setCookie(
            "match-linked-ident",
            issued("match-linked-ident", { qid: "qid-9", rt: "exempt", idh, sv: 19 }),
            1140,
          ),
        ],
        responseHeaders: {},
      },
    },
  });
  add({
    name: "linked room: an rt=timeout session of A is never exempted → queue",
    request: nav(`${BASE}/linked-sn/x`, {
      cookies: cookies(
        "match-safety",
        cookieValue("match-safety", { qid: "timeout", rt: "timeout", sv: 3 }),
      ),
    }),
    expect: { decision: redirectQueue("match-linked-sn", `${BASE}/linked-sn/x`) },
  });
  add({
    name: "linked room: an rt=safetynet session of A is never exempted → queue",
    request: nav(`${BASE}/linked-sn/x`, {
      cookies: cookies(
        "match-safety",
        cookieValue("match-safety", { qid: "sn-qid-1", rt: "safetynet" }),
      ),
    }),
    expect: { decision: redirectQueue("match-linked-sn", `${BASE}/linked-sn/x`) },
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
    name: "safety_net room without safetyNet config is queued like a scheduled room",
    request: nav(`${BASE}/safety-nocfg/x`),
    expect: { decision: redirectQueue("match-safety-nocfg", `${BASE}/safety-nocfg/x`) },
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

  // --- web login hand-off (wave 7): #idt=<token> on the queue URL, never for native clients ---
  const handoff = (rid: string, sub = "user-42") =>
    `#${IDENTITY_HANDOFF_FRAGMENT}=${signIdentityHandoff({
      iid: snapshot.iid,
      kid: "ik-1",
      secret: b64uEncode(ik1),
      claims: { v: 1, rid, sub, iat: NOW, exp: NOW + 300 },
    })}`;
  const H = `${BASE}/handoff/book`;
  add({
    name: "hand-off: browser redirect carries #idt for a logged-in user",
    request: nav(H, { userId: "user-42" }),
    expect: {
      decision: {
        ...redirectQueue("match-handoff", H),
        location: toQueue("match-handoff", H) + handoff("match-handoff"),
      },
    },
  });
  add({
    name: "hand-off: AJAX x-flowgate-redirect carries #idt",
    request: api(`${BASE}/handoff/api/seats`, {
      headers: { accept: "application/json", [HEADERS.ajax]: `${BASE}/handoff/page` },
      userId: "user-42",
    }),
    expect: {
      decision: {
        type: "ajax-queue",
        status: 200,
        responseHeaders: {
          ...NO_STORE,
          [HEADERS.redirect]:
            toQueue("match-handoff", `${BASE}/handoff/page`) + handoff("match-handoff"),
          "access-control-expose-headers": HEADERS.redirect,
        },
      },
    },
  });
  add({
    name: "hand-off: native client gets no #idt (it sends its bearer JWT)",
    request: api(`${BASE}/handoff/api/seats`, {
      headers: { accept: "application/json", "x-flowgate-client": "native" },
      userId: "user-42",
    }),
    expect: {
      decision: {
        type: "native-queue",
        status: 403,
        responseHeaders: { ...NO_STORE, [HEADERS.queue]: "match-handoff" },
        body: {
          code: "QUEUE_REQUIRED",
          rid: "match-handoff",
          enqueueUrl: `${QBASE}/v1/rooms/match-handoff/enqueue`,
        },
      },
    },
  });
  add({
    name: "hand-off: visitor not logged in → plain queue URL",
    request: nav(H),
    expect: { decision: redirectQueue("match-handoff", H) },
  });
  add({
    name: "hand-off: room without identityHandoff never gets #idt",
    request: nav(M1, { userId: "user-42" }),
    expect: { decision: redirectQueue("match-1", M1) },
  });
  add({
    name: "hand-off: identity-required room, same user id as claims.sub",
    request: nav(`${BASE}/handoff-req/book`, { userId: "user-7" }),
    expect: {
      decision: {
        ...redirectQueue("match-handoff-req", `${BASE}/handoff-req/book`),
        location:
          toQueue("match-handoff-req", `${BASE}/handoff-req/book`) +
          handoff("match-handoff-req", "user-7"),
      },
    },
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

  // --- safety net (dormant room: try-pass; the only fail-open path) ---
  const SN = `${BASE}/safety/book?x=1`;
  const UA = "Mozilla/5.0 vector";
  const snNav = (url: string, extra: Partial<VectorRequest> = {}) =>
    nav(url, {
      ip: "203.0.113.7",
      ...extra,
      headers: { accept: "text/html", "user-agent": UA, ...(extra.headers ?? {}) },
    });
  const call = (rid: string, url: string, o: { idh?: string } = {}) => ({
    rid,
    url,
    ua: UA,
    ...(o.idh ? { idh: o.idh } : {}),
  });
  const snToken = token("match-safety", SN, { rt: "safetynet", qid: "sn-qid-1" });
  add({
    name: "safety net dormant: try-pass PASS → session cookie (rt=safetynet) and pass, no redirect",
    request: snNav(SN),
    ports: { tryPass: { result: "pass", admissionToken: snToken.jws } },
    expect: {
      decision: {
        type: "pass",
        setCookies: [
          setCookie("match-safety", issued("match-safety", { qid: "sn-qid-1", rt: "safetynet" })),
        ],
        responseHeaders: {},
      },
      tryPass: [call("match-safety", SN)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  const snTokenApi = token("match-safety", `${BASE}/safety/api/seats`, {
    rt: "safetynet",
    qid: "sn-qid-2",
  });
  add({
    name: "safety net PASS on a native client → x-flowgate-session header",
    request: api(`${BASE}/safety/api/seats`, {
      ip: "203.0.113.7",
      headers: { accept: "application/json", "user-agent": UA, "x-flowgate-client": "native" },
    }),
    ports: { tryPass: { result: "pass", admissionToken: snTokenApi.jws } },
    expect: {
      decision: {
        type: "pass",
        setCookies: [],
        responseHeaders: {
          [HEADERS.session]: issued("match-safety", { qid: "sn-qid-2", rt: "safetynet" }),
        },
      },
      tryPass: [call("match-safety", `${BASE}/safety/api/seats`)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net active: try-pass QUEUE → redirect to the queue",
    request: snNav(SN),
    ports: { tryPass: { result: "queue" } },
    expect: { decision: redirectQueue("match-safety", SN), tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net QUEUE on an AJAX request → x-flowgate-redirect",
    request: api(`${BASE}/safety/api/seats`, {
      ip: "203.0.113.7",
      headers: {
        accept: "application/json",
        "user-agent": UA,
        [HEADERS.ajax]: `${BASE}/safety/page`,
      },
    }),
    ports: { tryPass: { result: "queue" } },
    expect: {
      decision: {
        type: "ajax-queue",
        status: 200,
        responseHeaders: {
          ...NO_STORE,
          [HEADERS.redirect]: toQueue("match-safety", `${BASE}/safety/page`),
          "access-control-expose-headers": HEADERS.redirect,
        },
      },
      tryPass: [call("match-safety", `${BASE}/safety/api/seats`)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  const TIMEOUT_COOKIE = setCookie(
    "match-safety",
    issued("match-safety", { qid: "timeout", rt: "timeout", sv: 3 }),
    180,
  );
  add({
    name: "safety net try-pass timeout + open policy → short rt=timeout session (3 min) and pass",
    request: snNav(SN),
    ports: { tryPass: { result: "timeout" } },
    expect: {
      decision: { type: "pass", setCookies: [TIMEOUT_COOKIE], responseHeaders: {} },
      tryPass: [call("match-safety", SN)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  const SC = `${BASE}/safety-closed/book`;
  add({
    name: "safety net try-pass timeout + closed policy → fail closed (503)",
    request: snNav(SC),
    ports: { tryPass: { result: "timeout" } },
    expect: { decision: { type: "fail-closed" }, tryPass: [call("match-safety-closed", SC)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net try-pass 500 + closed policy → fail closed (queue redirect)",
    request: snNav(SC),
    ports: { tryPass: { result: "http", status: 500 } },
    expect: {
      decision: redirectQueue("match-safety-closed", SC),
      tryPass: [call("match-safety-closed", SC)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  const timeoutPass = { type: "pass", setCookies: [TIMEOUT_COOKIE], responseHeaders: {} };
  // Review H1: any HTTP answer fails closed (queue), regardless of timeoutPolicy.
  for (const status of [429, 503, 404]) {
    add({
      name: `safety net try-pass ${status} + open policy → fail closed (queue), never a pass`,
      request: snNav(SN),
      ports: { tryPass: { result: "http", status } },
      expect: { decision: redirectQueue("match-safety", SN), tryPass: [call("match-safety", SN)] },
      shadow: { decision: "pass", reason: "would_try_pass" },
    });
  }
  add({
    name: "safety net try-pass 429 on an AJAX request → x-flowgate-redirect (fail closed)",
    request: snNav(`${BASE}/safety/api/seats`, {
      isNavigation: false,
      headers: {
        accept: "application/json",
        "user-agent": UA,
        [HEADERS.ajax]: `${BASE}/safety/page`,
      },
    }),
    ports: { tryPass: { result: "http", status: 429 } },
    expect: {
      decision: {
        type: "ajax-queue",
        status: 200,
        responseHeaders: {
          ...NO_STORE,
          [HEADERS.redirect]: toQueue("match-safety", `${BASE}/safety/page`),
          "access-control-expose-headers": HEADERS.redirect,
        },
      },
      tryPass: [call("match-safety", `${BASE}/safety/api/seats`)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net try-pass bad_response + open policy → fail closed (queue)",
    request: snNav(SN),
    ports: { tryPass: { result: "bad_response" } },
    expect: { decision: redirectQueue("match-safety", SN), tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net try-pass timeout after a recent queue answer → fail closed (queue)",
    request: snNav(SN),
    ports: { tryPass: { result: "timeout" } },
    memory: { rid: "match-safety", answer: "queue", ageSec: 10 },
    expect: { decision: redirectQueue("match-safety", SN), tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net try-pass network error after a recent queue answer → fail closed (queue)",
    request: snNav(SN),
    ports: { tryPass: { result: "network" } },
    memory: { rid: "match-safety", answer: "queue", ageSec: 60 },
    expect: { decision: redirectQueue("match-safety", SN), tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net try-pass timeout, queue answer older than 60 s → open policy applies",
    request: snNav(SN),
    ports: { tryPass: { result: "timeout" } },
    memory: { rid: "match-safety", answer: "queue", ageSec: 61 },
    expect: { decision: timeoutPass, tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net try-pass timeout after a recent PASS answer → open policy applies",
    request: snNav(SN),
    ports: { tryPass: { result: "timeout" } },
    memory: { rid: "match-safety", answer: "pass", ageSec: 5 },
    expect: { decision: timeoutPass, tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  const snBadToken = token("match-safety", SN, { rt: "safetynet", signer: stranger });
  add({
    name: "safety net PASS with a badly signed admission token is a bad response (fail closed, queue)",
    request: snNav(SN),
    ports: { tryPass: { result: "pass", admissionToken: snBadToken.jws } },
    expect: {
      decision: redirectQueue("match-safety", SN),
      tryPass: [call("match-safety", SN)],
    },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  add({
    name: "safety net: valid safetynet session is reused, no try-pass call",
    request: snNav(SN, {
      cookies: cookies(
        "match-safety",
        cookieValue("match-safety", { qid: "sn-qid-1", rt: "safetynet" }),
      ),
    }),
    ports: { tryPass: { result: "queue" } },
    expect: { decision: PASS, tryPass: [] },
  });
  add({
    name: "safety net: valid rt=timeout session is reused, no try-pass call",
    request: snNav(SN, {
      cookies: cookies(
        "match-safety",
        cookieValue("match-safety", { qid: "timeout", rt: "timeout", sv: 3 }),
      ),
    }),
    ports: { tryPass: { result: "queue" } },
    expect: { decision: PASS, tryPass: [] },
  });
  add({
    name: "safety net: expired rt=timeout session calls try-pass again",
    request: snNav(SN, {
      cookies: cookies(
        "match-safety",
        cookieValue("match-safety", { qid: "timeout", rt: "timeout", sv: 3, iat: NOW - 181 }),
      ),
    }),
    ports: { tryPass: { result: "queue" } },
    expect: { decision: redirectQueue("match-safety", SN), tryPass: [call("match-safety", SN)] },
    shadow: { decision: "pass", reason: "would_try_pass" },
  });
  const snQueued = token("match-safety", `${BASE}/safety/book`, { rt: "queue", qid: "qid-q" });
  add({
    name: "safety net: a queue admission token is accepted without try-pass",
    request: nav(`${BASE}/safety/book?flowgate_token=${snQueued.jws}`),
    ports: { tryPass: { result: "queue" } },
    expect: {
      decision: {
        type: "redirect",
        status: 302,
        location: `${BASE}/safety/book`,
        setCookies: [setCookie("match-safety", issued("match-safety", { qid: "qid-q" }))],
        responseHeaders: NO_STORE,
      },
      tryPass: [],
    },
  });
  add({
    name: "safety net: cancel with a safetynet session clears the cookie without a Front API call",
    request: nav(`${BASE}/safety-done`, {
      cookies: cookies(
        "match-safety",
        cookieValue("match-safety", { qid: "sn-qid-1", rt: "safetynet" }),
      ),
    }),
    expect: {
      decision: {
        type: "cancel",
        setCookies: [clearSetCookie("match-safety")],
        responseHeaders: {},
      },
      cancelled: [],
    },
  });

  // --- visitor accessor (review #137): `qid` only when it is a real queue id ---
  const RQ = "Q7mK2xT9bVwL4nR8sD1fGh"; // 22 chars: a real queue id
  const RQ2 = "Zp3Yc6Hn0JqU5eWd8AtB-_";
  add({
    name: "visitor: own session with a real qid exposes it",
    request: nav(M1, { cookies: cookies("match-1", cookieValue("match-1", { qid: RQ })) }),
    expect: {
      decision: PASS,
      visitor: { rid: "match-1", qid: RQ, reason: "queue", via: "cookie" },
    },
  });
  add({
    name: "visitor: sliding re-issue keeps the real qid",
    request: nav(`${BASE}/sliding/x`, {
      cookies: cookies(
        "match-sliding",
        cookieValue("match-sliding", { sm: "s", rt: "queue", qid: RQ }),
      ),
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [setCookie("match-sliding", issued("match-sliding", { sm: "s", qid: RQ }))],
        responseHeaders: {},
      },
      visitor: { rid: "match-sliding", qid: RQ, reason: "queue", via: "cookie" },
    },
  });
  add({
    name: "visitor: linked-room exemption carries the real qid with reason exempt",
    request: nav(`${BASE}/linked/x`, {
      cookies: cookies("match-1", cookieValue("match-1", { qid: RQ })),
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [
          setCookie(
            "match-linked",
            issued("match-linked", { qid: RQ, rt: "exempt", sv: 19 }),
            1140,
          ),
        ],
        responseHeaders: {},
      },
      visitor: { rid: "match-linked", qid: RQ, reason: "exempt", via: "cookie" },
    },
  });
  const tVis = token("match-1", `${BASE}/m1/api/seats`, { qid: RQ2 });
  add({
    name: "visitor: token redemption exposes the token's real qid",
    request: api(`${BASE}/m1/api/seats?flowgate_token=${tVis.jws}`),
    expect: {
      decision: {
        type: "pass",
        setCookies: [setCookie("match-1", issued("match-1", { qid: RQ2 }))],
        responseHeaders: {},
      },
      visitor: { rid: "match-1", qid: RQ2, reason: "queue", via: "cookie" },
    },
  });
  const tVisNative = token("match-1", `${BASE}/m1/api/seats`, { qid: RQ2 });
  add({
    name: "visitor: native token redemption reports via=header",
    request: api(`${BASE}/m1/api/seats`, {
      headers: {
        accept: "application/json",
        "x-flowgate-client": "native",
        [HEADERS.token]: tVisNative.jws,
      },
    }),
    expect: {
      decision: {
        type: "pass",
        setCookies: [],
        responseHeaders: { [HEADERS.session]: issued("match-1", { qid: RQ2 }) },
      },
      visitor: { rid: "match-1", qid: RQ2, reason: "queue", via: "header" },
    },
  });

  // Every pass that is backed by a session carries a visitor; the rest (disabled room) carries none.
  const V = (rid: string, reason: string, via: "cookie" | "header" = "cookie") => ({
    rid,
    reason,
    via,
  });
  const visitorByName: Record<string, ReturnType<typeof V> | null> = {
    "valid session cookie passes": V("match-1", "queue"),
    "session signed by a retired key still verifies": V("match-1", "queue"),
    "sliding session is re-issued on activity": V("match-sliding", "queue"),
    "x-flowgate-session header is accepted as a session": V("match-1", "queue", "header"),
    "linked room session passes and issues a cookie for this room": V("match-linked", "exempt"),
    "linked room: B session is capped at A's remaining lifetime (A has 4 min left)": V(
      "match-linked",
      "exempt",
    ),
    "linked room: B identity-required, A session of the same user passes": V(
      "match-linked-ident",
      "exempt",
    ),
    "disabled room passes without a cookie": null,
    "valid token on a non-navigation request → cookie + pass": V("match-1", "queue"),
    "native token → pass with x-flowgate-session (no cookie)": V("match-1", "queue", "header"),
    "identity required: session of the same user passes": V("match-ident", "queue"),
    "safety net dormant: try-pass PASS → session cookie (rt=safetynet) and pass, no redirect": V(
      "match-safety",
      "safetynet",
    ),
    "safety net PASS on a native client → x-flowgate-session header": V(
      "match-safety",
      "safetynet",
      "header",
    ),
    "safety net try-pass timeout + open policy → short rt=timeout session (3 min) and pass": V(
      "match-safety",
      "timeout",
    ),
    "safety net try-pass timeout, queue answer older than 60 s → open policy applies": V(
      "match-safety",
      "timeout",
    ),
    "safety net try-pass timeout after a recent PASS answer → open policy applies": V(
      "match-safety",
      "timeout",
    ),
    "safety net: valid safetynet session is reused, no try-pass call": V(
      "match-safety",
      "safetynet",
    ),
    "safety net: valid rt=timeout session is reused, no try-pass call": V(
      "match-safety",
      "timeout",
    ),
  };
  for (const c of cases) {
    if ((c.expect.decision as { type: string }).type !== "pass" || c.expect.visitor) continue;
    if (!(c.name in visitorByName)) throw new Error(`visitor expectation missing for "${c.name}"`);
    const v = visitorByName[c.name];
    if (v) c.expect.visitor = v;
  }

  const claimsOf = (
    rid: string,
    over: Partial<IdentityHandoffClaims> = {},
  ): IdentityHandoffClaims => ({
    v: 1,
    rid,
    sub: "user-42",
    iat: NOW - 10,
    exp: NOW + 290,
    ...over,
  });
  const idt = (c: IdentityHandoffClaims, o: { kid?: string; secret?: Uint8Array } = {}): string =>
    signIdentityHandoff({
      iid: "tz-web",
      kid: o.kid ?? "ik-1",
      secret: b64uEncode(o.secret ?? ik1),
      claims: c,
    });
  const [h0, h1, h2, h3] = idt(claimsOf("match-handoff")).split(".") as [
    string,
    string,
    string,
    string,
  ];
  // Expectations are written by hand (`ok` = the claims that were signed), not read back from the verifier.
  const forged = b64uEncode(
    new TextEncoder().encode(JSON.stringify(claimsOf("match-handoff", { sub: "admin" }))),
  );
  const hcase = (
    name: string,
    token: string,
    ok: IdentityHandoffClaims | null,
    rid = "match-handoff",
  ) => ({ name, rid, token, expect: ok });
  const identityHandoff = {
    description:
      "Wave 7 web login hand-off: verify `token` for room `rid` at `nowSec` with `keys` (iid, kid, secret). expect = claims, or null for anything invalid. MAC input = 'flowgate-idt.v1.' + iid + '.' + kid + '.' + b64u(claims JSON), HMAC-SHA256 with the base64url-decoded secret.",
    keys: { iid: "tz-web", keys: vectorKeys() },
    cases: [
      hcase("valid, active key", idt(claimsOf("match-handoff")), claimsOf("match-handoff")),
      hcase(
        "valid, retired key",
        idt(claimsOf("match-handoff"), { kid: "ik-0", secret: ik0 }),
        claimsOf("match-handoff"),
      ),
      hcase(
        "valid at exp",
        idt(claimsOf("match-handoff", { exp: NOW })),
        claimsOf("match-handoff", { exp: NOW }),
      ),
      hcase("expired by one second", idt(claimsOf("match-handoff", { exp: NOW - 1 })), null),
      hcase("other room", idt(claimsOf("match-handoff")), null, "match-1"),
      hcase(
        "lifetime 601 s",
        idt(claimsOf("match-handoff", { iat: NOW - 1, exp: NOW + 600 })),
        null,
      ),
      hcase(
        "lifetime 600 s",
        idt(claimsOf("match-handoff", { iat: NOW, exp: NOW + 600 })),
        claimsOf("match-handoff", { iat: NOW, exp: NOW + 600 }),
      ),
      hcase("exp not after iat", idt(claimsOf("match-handoff", { iat: NOW, exp: NOW })), null),
      hcase("empty sub", idt(claimsOf("match-handoff", { sub: "" })), null),
      hcase("unknown kid", idt(claimsOf("match-handoff"), { kid: "ik-9" }), null),
      hcase(
        "signed with another secret",
        idt(claimsOf("match-handoff"), { secret: ikStranger }),
        null,
      ),
      hcase("unknown integration", `other.${h1}.${h2}.${h3}`, null),
      hcase("tampered claims", `${h0}.${h1}.${forged}.${h3}`, null),
      hcase("three segments", `${h0}.${h1}.${h2}`, null),
      hcase("five segments", `${h0}.${h1}.${h2}.${h3}.x`, null),
      hcase("padded base64url", `${h0}.${h1}.${h2}=.${h3}`, null),
      hcase("not a token", "garbage", null),
    ],
  };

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
    identityHandoff,
  };
}
