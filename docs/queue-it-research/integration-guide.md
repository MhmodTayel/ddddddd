# FlowGate connector — integration guide for Tazkarti app teams

Audience: teams that own a Tazkarti web/API service and want it protected by a FlowGate waiting room.
Scope: the in-app connector (architecture doc 30 §3.1, option A; ADR-0008). Everything below describes behaviour that exists in `packages/connector-core`, `packages/connector-fastify` and `packages/connector-nestjs`. Items that are not implemented are listed in [§9](#9-known-limitations).

## 1. How it works (the part you need to know)

The connector is request middleware in **your** service. For every request it:

1. Matches the request against the integration **rules** (first match wins). No match, or an `ignore` rule → your app runs untouched.
2. A `queue` rule for room `R`:
   - valid session cookie `flowgate_s_<R>` (or `x-flowgate-session` header) → request passes;
   - a session for a *linked* room passes and is re-issued for `R`;
   - a valid admission token (`?flowgate_token=` or `x-flowgate-token`) → the connector verifies the Ed25519 signature **locally**, checks room, target URL and (for identified rooms) the user, sets the session cookie and redirects to the clean URL (token removed);
   - otherwise → redirect (`302`) to the queue page. AJAX callers (`x-flowgate-ajax` header) get `200` + `x-flowgate-redirect`; native apps (`x-flowgate-client: native`) get `403 QUEUE_REQUIRED` JSON.
3. A `cancel` rule clears the session cookie and tells the Front API the ticket is `completed` (use it on the "order confirmed" URL).

Returning visitors never touch the queue system: cookie and token checks are local (no I/O). The only server-to-server calls are the optional single-use `consume` (first use of a token, rooms with `singleUseAdmission`) and `cancel`.

Rules, rooms and the queue URL come from a **signed integration config** that the connector polls (`GET /v1/integrations/{iid}/config`, ETag, every 30 s, Ed25519 JWS verified against the FlowGate JWKS). Admins edit it in the admin console; you never hand-write rules in code.

## 2. Install

The connector packages are workspace packages in the FlowGate monorepo and export TypeScript source (no build step, `private: true`; they are not on a public registry). Add them to your service in the monorepo:

```jsonc
// NestJS service
"dependencies": {
  "@flowgate/connector-nestjs": "workspace:*"
}
// Fastify service
"dependencies": {
  "@flowgate/connector-fastify": "workspace:*"
}
```

Requirements: Node.js ≥ 22.12. NestJS adapter: `@nestjs/common` and `@nestjs/core` **11.2.14**, `reflect-metadata` 0.2.2, `rxjs` 7.8.2 (exact versions are pinned as peer dependencies), on either `@nestjs/platform-express` or `@nestjs/platform-fastify`. Fastify adapter: `fastify` 5.12.10.

## 3. Configuration

| Option (code) | What it is |
|---|---|
| `integrationId` | Your integration id, e.g. `tz-web`. Must equal `iid` in the signed snapshot, otherwise the snapshot is rejected. |
| `configUrl` | Full URL of `GET /v1/integrations/{iid}/config`. |
| `readKey` | Bearer read key for that endpoint. |
| `jwksUrl` | `https://…/.well-known/flowgate-jwks.json` (cached, refreshed hourly). |
| `pinnedJwks` | Optional `[{kid, x}]` admission public keys baked into your build. They are always trusted, so a JWKS outage cannot lock visitors out. Recommended. |
| `integrationKeys` | Keyring `[{kid, secret (base64url), status: "active" \| "next" \| "retired"}]`. The `active` key signs session cookies and Front API requests; **every** entry verifies cookies. |
| `pepper` | Identity-hash pepper (same value as the Front API). |
| `bootstrapConfig` | Unsigned `IntegrationConfigSnapshot` baked into your build; used until the first successful fetch (and kept if fetches keep failing). |
| `frontApiBaseUrl` | Front API base URL for `consume` / `cancel`. The native-app `enqueueUrl` is also derived from the snapshot's `queueBaseUrl`. |
| `frontApiTimeoutMs` | Default 800. |
| `getUserId(req)` | Returns the logged-in user id. **Required** for rooms with `identityRequired`: without it such a room never admits (fails closed). |
| `mode` | `"enforce"` (default) or `"shadow"`; see §6. |
| `onDecision`, `onEvent`, `logger` | Observability hooks; see §6 and §8. |
| `poll` | Background polling, default `true` (turn off only in tests). |

**Environment variables.** The library itself reads exactly one: `FLOWGATE_CONNECTOR_MODE` (`enforce` | `shadow`; empty = `enforce`; any other value throws at startup; an explicit `mode` option wins). All other settings are plain options: read them from your own configuration. The names we recommend for your service config are:

```
FLOWGATE_INTEGRATION_ID=tz-web
FLOWGATE_CONFIG_URL=https://flowgate.example/v1/integrations/tz-web/config
FLOWGATE_CONFIG_READ_KEY=...            # secret
FLOWGATE_JWKS_URL=https://flowgate.example/.well-known/flowgate-jwks.json
FLOWGATE_INTEGRATION_KEYS=[{"kid":"ik-2026-01","secret":"...","status":"active"}]   # secret
FLOWGATE_PEPPER=...                      # secret
FLOWGATE_FRONT_API_URL=https://flowgate.example
FLOWGATE_CONNECTOR_MODE=shadow           # read by the library itself
```

Secrets come from your secret store, never from the repository.

## 4. NestJS

```ts
import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config"; // your own config source
import { FlowGateModule } from "@flowgate/connector-nestjs";
import bootstrap from "./flowgate-bootstrap.json"; // snapshot baked into the build

@Module({
  imports: [
    FlowGateModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        integrationId: cfg.getOrThrow("FLOWGATE_INTEGRATION_ID"),
        configUrl: cfg.getOrThrow("FLOWGATE_CONFIG_URL"),
        readKey: cfg.getOrThrow("FLOWGATE_CONFIG_READ_KEY"),
        jwksUrl: cfg.getOrThrow("FLOWGATE_JWKS_URL"),
        integrationKeys: JSON.parse(cfg.getOrThrow("FLOWGATE_INTEGRATION_KEYS")),
        pepper: cfg.getOrThrow("FLOWGATE_PEPPER"),
        frontApiBaseUrl: cfg.getOrThrow("FLOWGATE_FRONT_API_URL"),
        bootstrapConfig: bootstrap,
        getUserId: (req) => req.user?.id, // Express: set by your auth middleware that runs earlier
      }),
    }),
  ],
})
export class AppModule {}
```

`FlowGateModule.forRoot({...})` takes the same options synchronously. The module is global and works on both platforms with identical decisions (it is exercised against the shared conformance vectors on Express and on Fastify):

- **Express platform:** a Nest middleware registered for all routes. Use your own `app.set("trust proxy", …)` so `req.protocol`/`req.host` reflect the public URL. The connector builds the URL the visitor used; token `tgt` and rule matching depend on it.
- **Fastify platform:** an `onRequest` hook on the Fastify instance. Configure `new FastifyAdapter({ trustProxy: true })` behind a proxy for the same reason.
- Order: on Express, middleware order follows Nest's module order; import `FlowGateModule` **after** the module that resolves your user if `getUserId` reads `req.user`. On Fastify the hook runs at `onRequest`, i.e. before body parsing and before Nest guards/pipes, so `getUserId` must not depend on Nest guards; read the session/JWT yourself (e.g. verify the cookie or `Authorization` header).
- Inject the connector (`@Inject(FLOWGATE_CONNECTOR)`) to read `counters()` for a metrics endpoint.
- Lifecycle: the first config/JWKS fetch runs in `onApplicationBootstrap` (failures are logged; the bootstrap config stays); polling stops on application shutdown (call `app.enableShutdownHooks()`).

## 5. Fastify

```ts
import Fastify from "fastify";
import { flowgate } from "@flowgate/connector-fastify";

const app = Fastify({ trustProxy: true });
await app.register(flowgate, {
  integrationId: process.env.FLOWGATE_INTEGRATION_ID!,
  configUrl: process.env.FLOWGATE_CONFIG_URL!,
  readKey: process.env.FLOWGATE_CONFIG_READ_KEY!,
  jwksUrl: process.env.FLOWGATE_JWKS_URL!,
  integrationKeys: JSON.parse(process.env.FLOWGATE_INTEGRATION_KEYS!),
  pepper: process.env.FLOWGATE_PEPPER!,
  frontApiBaseUrl: process.env.FLOWGATE_FRONT_API_URL!,
  bootstrapConfig,
  getUserId: (req) => req.user?.id,
});
```

The plugin registers an `onRequest` hook on the root instance (it does not use encapsulation) and decorates the instance with `app.flowgate` (the connector; `counters()`). Register it before your routes' own hooks if they must see an already-admitted request.

## 6. Rules of the road

1. **Put the connector on the origin that serves the protected pages and APIs.** A request is admitted only by a server-side check. Client-side-only checks (hiding a button, redirecting in JavaScript) protect nothing.
2. **Protect the APIs, not just the pages.** The booking API endpoints must match a `queue` rule. Browser `fetch` callers that send the header `x-flowgate-ajax: <current page URL>` get `200` + `x-flowgate-redirect` (CORS-exposed), and your front-end must navigate to that URL. Native apps send `x-flowgate-client: native` and handle `403 QUEUE_REQUIRED` (`rid`, `enqueueUrl`); they pass the admission token in `x-flowgate-token` and keep the returned `x-flowgate-session` header.
3. **Never cache protected responses publicly.** Redirects and queue answers are `Cache-Control: no-store`. Do not put a shared cache in front of matched URLs without varying on the session cookie.
4. **Single-use and identity.** For rooms with `singleUseAdmission` the first use of a token calls `consume`. For `identityRequired` rooms provide `getUserId`; the token and the session are bound to the user.
   **One place per account (identity rooms).** With room `identityPolicy: "required"` (or `optional` for logged-in visitors) the Front API verifies the Tazkarti JWT (`TAZKARTI_JWKS_URL`) at enqueue, derives `idh = HMAC(pepper, userId)` and a deterministic `qid` from it, so a second enqueue by the same account (any browser or network) returns the **existing** place (`200`, `existing: true`). The ticket and the admission token carry `idh`. In the connector, `getUserId(req)` must return the same user id the JWT's `sub` carries; the connector computes `HMAC(pepper, userId)` with the shared `pepper` and rejects a token whose `idh` differs (`token_rejected:identity_mismatch`), a token when no user is available (`identity_missing`), and a session cookie issued to another user. Sharing an admission link or a cookie with another account therefore does not work; for anonymous rooms the single-use `consume` is the protection instead.
   **Web login hand-off (wave 7).** The queue page lives on another origin and cannot read Tazkarti's login, so the connector hands it over. When the room's published config has `identityHandoff` (any `identityPolicy` other than `none`) and `getUserId(req)` returns a user, the queue URL (browser `302 Location`, and the `x-flowgate-redirect` header for AJAX callers) ends in `#idt=<token>`:

   ```
   token = iid "." kid "." b64u(JSON {v:1, rid, sub, iat, exp}) "." b64u(HMAC-SHA256(secret, "flowgate-idt.v1." iid "." kid "." b64u(JSON)))
   ```

   `secret` is the integration's **active** connector key (the one that signs session cookies); `sub` is the id `getUserId` returned; `exp = iat + 300 s` (the Front API refuses a lifetime above 600 s). The queue page reads the fragment, removes it with `history.replaceState`, keeps the token in memory and in `sessionStorage` (per room, for reloads) and sends it as `x-flowgate-identity` on the challenge and enqueue calls. The Front API resolves the visitor in this order: bearer JWT (native apps), then a hand-off that verifies against `FRONT_INTEGRATION_KEYS` (the `rid` must be the room being entered, key active, next or retired, not expired), else nobody. A hand-off that fails for any reason is treated as "not logged in" (`identityPolicy: "required"` answers `ROOM_REQUIRES_LOGIN`); the answer never says why. Native apps (`x-flowgate-client: native`) keep using their bearer JWT and never get a fragment. Other-language connectors implement the format against `packages/connector-core/test/vectors/decisions.json` (`identityHandoff` section and the `hand-off:` decision cases).

   Privacy properties: the fragment is never sent to a server, CDN, proxy or access log, and never appears in `Referer`; the token is gone from the address bar before the first API call, so it is not in browser history, bookmarks or a copied link. It only says *who* the visitor is for one room and 5 minutes; it is not an admission, so a leaked token cannot skip the queue (it can only let someone join that room as that user until it expires). The Front API stores no token: it keeps `idh = HMAC(pepper, sub)` as before, and the page never sees the plain user id (the token is opaque to it; its `sub` is readable by anyone holding the token, so treat it like a short-lived credential in the visitor's tab). Rotate the connector key as usual (section 10): tokens signed with a retired key keep verifying while it stays in `FRONT_INTEGRATION_KEYS`.
5. **End the session on completion.** Add a `cancel` rule for the "order confirmed" URL so the ticket is closed (best effort; a failing cancel never blocks the request).
6. **Keep the bootstrap config current** in each release, so a cold start with an unreachable config endpoint still enforces your rules.

## 7. Shadow (log-only) mode and rollout

`FLOWGATE_CONNECTOR_MODE=shadow` (or `mode: "shadow"`) makes the connector compute every decision exactly as in enforce mode but **apply nothing**: no redirect, no 403/200 queue answer, no cancel, no cookie or response header; the request always continues to your app. Specifically:

- Front API calls are suppressed: `consume` is assumed `ok` and `cancel` is not sent. So shadow mode has no side effect on tickets or admissions; decisions that depend on a failed/duplicate consume are therefore not reproduced in shadow.
- Each decision produces a record `{mode, decision, rid?, reason, method, path}` (`decision`: `pass`, `redirect`, `ajax-queue`, `native-queue`, `cancel`, `ignore`; `reason` examples: `no_rule`, `no_session`, `session`, `token_accepted`, `token_rejected:<why>`, `room_disabled`, `unknown_room`). The default hook writes one JSON log line (`flowgateDecision`) to the logger (pino-compatible; the Fastify plugin uses `app.log`, otherwise a JSON console logger) and every decision increments an in-memory counter (`connector.counters()`, labels mode/decision/rid/reason). Requests no rule matched (`no_rule`) are counted but not logged. Pass `onDecision` to send records to your own metrics instead (the in-memory counter keeps running; the default log line is replaced by your hook).
- An internal error never blocks in shadow mode (it is logged and the request continues). In enforce mode it fails closed with `503 {"code":"CONNECTOR_ERROR"}`.

Recommended rollout:

1. **Shadow on a real on-sale.** Deploy with `shadow` while the room and rules are published in the admin console. Visitors are unaffected. Collect the decision logs/counters for the whole sale.
2. **Compare.** Expected: `redirect`/`ajax-queue`/`native-queue` with `reason=no_session` for traffic that would have been queued; the share of `pass` with `session` should stay near zero until enforce (nobody holds sessions yet). Investigate any `ignore` on a URL that should be protected (missing rule), any `unknown_room`, `token_rejected:*` and any 5xx/error log lines.
3. **Enforce on a low-risk event** (small match, low traffic) by switching the variable to `enforce` (restart/redeploy; the mode is read at startup). Watch queue-page errors, redirect loops and the same counters.
4. **Enforce everywhere** after one clean event.

Rollback is the reverse switch (`shadow`), or disabling the room / rule in the admin console (new config reaches connectors within ~30 s).

## 8. Failure behaviour

| Situation | What happens |
|---|---|
| Config endpoint down / bad signature / `iid` mismatch / version regression | Last good snapshot (or the bootstrap config) stays in force; warning logged. Rooms stay enforced. |
| Every login in an identity room is rejected (`ROOM_REQUIRES_LOGIN`) right after enabling `TAZKARTI_JWT_ISSUER` / `TAZKARTI_JWT_AUDIENCE` | The Front API now requires `iss` to equal `TAZKARTI_JWT_ISSUER` exactly (no trailing-slash tolerance) and `aud` (string or array) to contain `TAZKARTI_JWT_AUDIENCE`. Decode a failing JWT and compare both claims. Both variables are mandatory in production whenever `TAZKARTI_JWKS_URL` is set; the service refuses to start without them. |
| JWKS down | Cached keys plus `pinnedJwks`. With neither, tokens cannot verify, so visitors without a session are sent to the queue (closed). |
| No `active` key in `integrationKeys` | Internal error → `503` in enforce mode (closed). |
| Front API `consume` unreachable (timeout, 5xx) | The room's `consumeFailPolicy` decides (`closed` → queue, `open` → admit). It is a per-room setting in the integration config; use `closed` unless the room owner explicitly chooses otherwise. |
| Front API answers `401 UNAUTHORIZED` or `403 FORBIDDEN` | **Configuration error** (wrong keys, or this integration is not allowed for the room). Logged at `error` level ("Front API answered 403 to consume for room …"), event `front_api_config_error`, and then handled like an outage: `consumeFailPolicy` applies. Fix the keys/room permissions; do not wait for it to clear. `cancel` failures are logged the same way and never block the request. |
| `getUserId` or other internal exception | Enforce: `503` (closed). Shadow: request continues. |
| A rule references a room missing from the snapshot | The request is not queued (`ignore`, reason `unknown_room`, event `unknown_room`). That is a publishing error: alert on it. |

Events (`onEvent`, also logged): `token_rejected`, `consume_failed_open`, `consume_failed_closed`, `cancel_failed`, `front_api_config_error`, `unknown_room`, `safety_net_not_implemented`.

## 9. Known limitations

- `mode: "safety_net"` rooms (dormant try-pass, the only path allowed to fail open) are **not implemented** in the connector yet: they are treated as `scheduled` rooms (fail closed) and emit `safety_net_not_implemented`.
- The connector does not yet receive config pushes (SSE); it polls every 30 s.
- Shadow mode does not exercise the Front API; its `consume`/`cancel` behaviour is only tested in enforce mode.
- `enforce`/`shadow` is read at startup; changing the variable needs a restart.

## 10. Key rotation

Integration (session-cookie / Front API signing) keys are a keyring with a `kid`:

1. Add the new key as `next` in your connector keyring **and** in FlowGate's `FRONT_INTEGRATION_KEYS` (Vault, then a Front API rollout; key-rotation runbook §5). The admin console does not manage these keys: `integration.hmac_kid` there is only a label. All statuses verify; only `active` signs.
2. Deploy to **all** instances so everyone can verify it.
3. Promote it to `active` (and the old one to `retired`). New cookies are signed with the new key; sessions signed by the retired key still verify until they expire.
4. After the longest session validity (`sessionValidityMin` of the room), remove the retired key.

Admission (token) keys are published through the JWKS; rotation there needs no connector change as long as the JWKS is reachable, or the new key is added to `pinnedJwks` in the next release. Rotating the `pepper` re-queues identified visitors (hash mismatch) — avoid doing it during a sale.

## 11. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Nothing is ever queued | Mode is `shadow`; rule does not match the URL (check `no_rule` counters); `unknown_room`; room `enabled: false` (reason `room_disabled`). |
| Redirect loop after the queue | The admission token's `tgt` (scheme/host/path) differs from the URL the connector computes: missing `trustProxy`/`trust proxy`, so the connector sees `http://internal-host`. See `token_rejected:target_mismatch`. |
| `ROOM_REQUIRES_LOGIN` in an identified room although the visitor is logged in | The connector had no user at redirect time (no `#idt` on the queue URL), the room's published config lacks `identityHandoff` (republish the integration), the hand-off expired (visitor waited > 5 min on the booking page), or `FRONT_INTEGRATION_KEYS` lacks the connector's key. Watch `flowgate_identity_total{source="invalid"}`. |
| Everyone queued again after login | Identified room and `getUserId` returns nothing at connector time (guards run later on Fastify), `token_rejected:identity_missing`, or `identity_mismatch`. |
| `token_rejected:already_used` | Single-use token replayed or opened in a second tab. Expected. |
| Cookie not accepted on sibling subdomains | Snapshot room `cookieDomain` unset/incorrect; sessions are per room (`flowgate_s_<rid>`). |
| `503 CONNECTOR_ERROR` | Internal error; check `flowgate: connector error` logs (no `active` integration key, `getUserId` throwing, bad config). |
| `front_api_config_error` in logs | Front API 401/403: wrong `integrationKeys`/`integrationId`, or room not permitted for this integration. |
| `flowgate: config refresh failed` warnings | Wrong `configUrl`/`readKey`, clock skew, or JWKS missing the snapshot signing key. Enforcement continues on the last good config. |

## 12. What NOT to do

- Do not rely on client-side checks, hidden buttons or SPA redirects. Enforcement must be on the server that serves the pages and APIs.
- Do not match only HTML pages; unprotected APIs let bots skip the queue.
- Do not log, store or forward `flowgate_token` values or session cookies. The connector strips the token from the URL with a `302`; keep it out of analytics and `Referer`.
- Do not share `integrationKeys` or the `pepper` across integrations, commit them, or ship them to browsers.
- Do not set `consumeFailPolicy: "open"` to "make it work" when you see `front_api_config_error`; fix the credentials.
- Do not cache matched URLs at a CDN without bypassing/varying on the session cookie.
- Do not switch to `enforce` for a big on-sale before a clean shadow run.
- Do not copy decision logic into your app; upgrade the connector package instead (the shared conformance vectors guarantee identical behaviour across adapters).

## 13. Edge connector (Cloudflare Worker)

For sites behind Cloudflare, `packages/connector-cloudflare` runs the **same decision logic** (`connector-core`: rules, session cookies, admission tokens, single-use `consume`, `cancel`, safety-net try-pass, shadow mode, the shared conformance vectors) as a Worker in front of the origin. Use it when you cannot or do not want to change the origin application. Visitors without a valid session never reach the origin.

How it differs from the in-app adapters:

- **Crypto and I/O.** connector-core's logic depends on a small `ConnectorCrypto` interface. The Worker uses the WebCrypto implementation (`webCrypto`: Ed25519 verify, HMAC-SHA256, SHA-256), `fetch`, and the Cache API / optional KV. No `nodejs_compat`, no `node:*` imports (the build test checks the bundle). The Node implementation is unchanged for Fastify/NestJS.
- **No background timers.** The first request on a cold isolate fetches JWKS + signed config before deciding (a few hundred ms, once per isolate). After that the config is refreshed in the background (`ctx.waitUntil`) every 30 s (`FLOWGATE_CONFIG_REFRESH_SEC`), the JWKS every hour. Last known good is kept in memory, and every successful answer is copied to the Cache API (and to KV when `FLOWGATE_KV` is bound): a new isolate falls back to that copy when the control plane is down (network error, timeout or 5xx; 4xx still surfaces as the configuration error it is). The copy is verified like a fresh one.
- **Failure policy is unchanged** (§8): active rooms fail closed. With no bootstrap config and no reachable/cached signed config the Worker answers `503 {"code":"CONNECTOR_ERROR"}` (it cannot know what to protect) until the first config arrives; set `FLOWGATE_BOOTSTRAP_CONFIG` to enforce from a baked-in snapshot instead. Missing or malformed bindings are `503` in enforce mode; an explicit `shadow` Worker keeps serving. An unreachable origin is `502`.
- **Client IP** for safety-net try-pass is `CF-Connecting-IP`.

### Deploy

```ts
// src/worker.ts of your own Worker project (or use the packaged dist/worker.mjs as is)
import { createFlowGateWorker } from "@flowgate/connector-cloudflare";
export default createFlowGateWorker({
  getUserId: async (request, env) => /* decode your session / JWT, return the user id or undefined */ undefined,
});
```

`pnpm --filter @flowgate/connector-cloudflare build` produces `packages/connector-cloudflare/dist/worker.mjs` (anonymous rooms only; identity rooms need your own entry with `getUserId`). Terraform (`infra/cloudflare/terraform/edge_connector.tf`, off by default) uploads the bundle and the route; see `infra/cloudflare/README.md`.

| Binding | Kind | Meaning |
|---|---|---|
| `FLOWGATE_INTEGRATION_ID` | var | integration id (`tz-web`) |
| `FLOWGATE_FRONT_API_URL` | var | Front API base URL (consume, cancel, try-pass; base of the defaults below) |
| `FLOWGATE_CONFIG_URL` | var, optional | default `{FRONT_API_URL}/v1/integrations/{iid}/config` |
| `FLOWGATE_JWKS_URL` | var, optional | default `{FRONT_API_URL}/.well-known/flowgate-jwks.json` |
| `FLOWGATE_PINNED_JWKS` | var, optional | JSON `[{kid,x}]`, always trusted (recommended) |
| `FLOWGATE_BOOTSTRAP_CONFIG` | var, optional | JSON snapshot used until the first signed config |
| `FLOWGATE_CONNECTOR_MODE` | var, optional | `enforce` (default) or `shadow` |
| `FLOWGATE_CONFIG_REFRESH_SEC`, `FLOWGATE_JWKS_REFRESH_SEC`, `FLOWGATE_FRONT_API_TIMEOUT_MS` | var, optional | 30, 3600, 800 |
| `FLOWGATE_CONFIG_READ_KEY` | **secret** | bearer key of the config endpoint |
| `FLOWGATE_INTEGRATION_KEYS` | **secret** | keyring JSON `[{kid,secret,status}]` |
| `FLOWGATE_PEPPER` | **secret** | identity-hash pepper |
| `FLOWGATE_KV` | KV binding, optional | second last-known-good store |

Rules of the road for the Worker: the route must cover every protected path including APIs (§6.2); do not put another cache in front of matched URLs (§6.3); roll out in `shadow` first (§7: set the variable, redeploy). Decision records go to the Worker's logs (`wrangler tail` / Workers Logs) as JSON lines.

Not covered: Worker unit tests run against fakes (Node WebCrypto, fake `fetch` / Cache API); a real deployment has not been exercised yet, so do the shadow rollout on staging first.

## 14. Domain events (RabbitMQ) for Tazkarti's backend team

FlowGate and Tazkarti's backend talk over RabbitMQ (ADR-0013). Two durable **topic** exchanges, both declared by FlowGate (declaring them yourself with the same arguments is harmless):

| Exchange | Who publishes | Routing key = event `type` |
|---|---|---|
| `tazkarti` | Tazkarti's backend | `tazkarti.order.completed`, `tazkarti.checkout.health`, `tazkarti.event.soldout` |
| `flowgate` | FlowGate (transactional outbox, persistent, publisher confirms) | `flowgate.room.phase_changed`, `flowgate.room.stats.minute`, `flowgate.visitor.notify` |

Every message is JSON (`content-type: application/json`, persistent) in one envelope. The TypeScript types are in `packages/protocol/src/contract.ts` (`EventEnvelope` and the `*Event` types); the examples below match them exactly.

```json
{ "id": "<unique string, max 128>", "type": "<routing key>", "at": "<ISO-8601>", "data": { } }
```

- `id` is the dedupe key: FlowGate applies an `id` once, so **retry a publish with the same `id`**, never a new one. Use a UUID or your order/event id.
- `type` must equal the routing key. `at` is when it happened (ISO-8601, UTC).
- Delivery is at-least-once. A message that fails validation, or keeps failing, is dead-lettered to `flowgate.event-bridge.dead` (exchange `flowgate.dlx`); the platform team watches that queue. **A dead-lettered `order.completed` is a session slot that is never freed**, so alert on it.

### 13.1 What Tazkarti publishes (to exchange `tazkarti`)

#### `tazkarti.order.completed`

Publish once per **successfully completed order** (payment confirmed), from your order service, not from the web layer. FlowGate then marks the visitor's queue item completed, frees the concurrency-cap slot of fixed sessions and drops the notification opt-in.

```json
{
  "id": "0b2f6c0e-5e0a-4f4e-9d8e-6c0f5a3d1b11",
  "type": "tazkarti.order.completed",
  "at": "2026-03-01T18:42:07.512Z",
  "data": {
    "roomId": "cup-final-2026",
    "eventId": "evt-48213",
    "flowgateQid": "mYq3Zp0xT1c8mQy4Rk2VdA",
    "userId": "u-77120",
    "orderId": "ord-9931204"
  }
}
```

| Field | Required | Notes |
|---|---|---|
| `orderId` | yes | Non-empty string (max 256). Audit only. |
| `roomId` **or** `eventId` | one of them | `roomId`: the FlowGate room id (`^[a-z0-9][a-z0-9-]{1,62}$`). `eventId`: the room's `tazkartiEventId`; the message then applies to **every published room of that event**. Prefer `roomId` when you have it (see below). |
| `flowgateQid` **or** `userId` | one of them | See the next paragraph. `flowgateQid` is 16 to 64 characters of `A-Za-z0-9_-`. |

**Anonymous checkouts MUST send `flowgateQid`** (review #121). For a logged-in visitor in an identity room (`identityPolicy: "required"`, or `"optional"` with a logged-in visitor) FlowGate derives the same `qid` from `userId`, so `userId` alone is enough. An **anonymous** visitor's `qid` is random and cannot be derived, so a message with neither a `flowgateQid` nor a `userId` is rejected (dead-lettered) and the visitor's slot stays occupied until the session expires. If you have both, send both: `flowgateQid` wins.

**Where your site gets the `qid`.** The connector hands the visitor it already validated on this request to your code as a `FlowGateVisitor` (review #137):

```ts
interface FlowGateVisitor {
  rid: string;                  // your `roomId`
  qid?: string;                 // present only when it is a real queue id (16 to 64 chars of A-Za-z0-9_-)
  reason: "queue" | "exempt" | "safetynet" | "timeout" | ...; // how the visitor was admitted (the session's `rt`)
  via: "cookie" | "header";     // where the session came from
}
```

It is `undefined` when the request was not admitted through a session: no rule matched, the room is disabled, or the connector runs in `shadow` mode. Because the connector has already verified the session on this request, the accessor is trustworthy; read it when the **checkout request** is made and store `visitor.rid` / `visitor.qid` with the cart or order row, because the payment confirmation may arrive from a webhook that carries no cookie.

Fastify (`@flowgate/connector-fastify`): `request.flowgate`.

```ts
app.post("/checkout", async (request) => {
  const visitor = request.flowgate; // FlowGateVisitor | undefined
  const order = await createOrder({ flowgateRid: visitor?.rid, flowgateQid: visitor?.qid });
  return order;
});
// later, in the order service, when publishing:
// data: { roomId: order.flowgateRid, orderId, ...(order.flowgateQid ? { flowgateQid: order.flowgateQid } : userId ? { userId } : {}) }
```

NestJS (`@flowgate/connector-nestjs`, Express and Fastify platforms): the `@FlowGateVisitor()` parameter decorator (the connector also sets `req.flowgate`).

```ts
import { FlowGateVisitor } from "@flowgate/connector-nestjs";

@Post("checkout")
checkout(@FlowGateVisitor() visitor: FlowGateVisitor | undefined) {
  return this.orders.create({ flowgateRid: visitor?.rid, flowgateQid: visitor?.qid });
}
```

Cloudflare Worker (`@flowgate/connector-cloudflare`): the Worker forwards the visitor to the origin as request headers `x-flowgate-visitor-rid`, `x-flowgate-visitor-qid` (only when there is a real qid) and `x-flowgate-visitor-reason`. The Worker removes every incoming `x-flowgate-visitor-*` header before forwarding, so a client cannot spoof them. **The origin must only trust these headers when it is reachable solely through the Worker** (lock it down with Cloudflare Authenticated Origin Pulls, a private tunnel or an IP allow-list); otherwise anyone who can call the origin directly can set them.

```ts
const rid = req.headers["x-flowgate-visitor-rid"];     // string | undefined
const qid = req.headers["x-flowgate-visitor-qid"];     // string | undefined: absent when there is no real qid
```

**When `qid` is `undefined`, there is no queue item to complete, so do not send `flowgateQid`.** Send `userId` instead when the visitor is logged in; if the visitor is anonymous, publish nothing (the event would only be dead-lettered). This covers `reason` = `timeout` (a fail-open pass of a safety-net room: the session carries the pseudo qid `timeout`, which the accessor never exposes) and a missing visitor (the matched URL was not protected). For `reason` = `exempt` (a linked room's pass) send the `roomId` and `qid` from the visitor as usual.

*Fallback (only if you cannot use the accessor, for example an NGINX or custom connector):* parse the session yourself. The session lives in the cookie `flowgate_s_<roomId>` (cookie sessions) or the request header `x-flowgate-session` (native/header sessions); the value is `v1.<kid>.<rid>.<qid>.<iat>.<sv>.<sm>.<rt>.<idh>.<mac>`: ten dot-separated parts. `qid` is the 4th part, `rid` the 3rd and `rt` the 8th. Only do this on a request the connector has already admitted (it verified the MAC), never with a cookie from another source, and treat a `qid` that does not match `^[A-Za-z0-9_-]{16,64}$` (such as the literal `timeout`) as absent. The admission token (`flowgate_token`) is not an option: it exists only on the first request after the queue and the connector strips it with a `302`.

#### `tazkarti.checkout.health`

Publish **at least every 15 seconds per checkout back end** while a room that uses dynamic outflow is open (`dynamicOutflow.backend` must equal `backend`). FlowGate keeps the latest row per back end and treats health older than the room's `staleAfterSec` (30 to 600 s, set per room) as **stale**: the outflow is then held, not raised, and the metric `flowgate_dynamic_outflow_stale` goes to 1. So the cadence must be well under `staleAfterSec`: aim for 10 to 15 s, never more than 15 s.

```json
{
  "id": "5d7e1c0a-3b52-47d5-bb9e-0a6a9c1f6d10",
  "type": "tazkarti.checkout.health",
  "at": "2026-03-01T18:42:15.000Z",
  "data": { "backend": "checkout-main", "p95Ms": 640, "errorRate": 0.004, "windowSec": 30 }
}
```

`p95Ms` is the 95th percentile of checkout latency in milliseconds over the last `windowSec` seconds (integer 1 to 86400), `errorRate` the fraction of failed requests in the same window (0 to 1, not a percentage). A stale or older `at` never overwrites a newer row.

#### `tazkarti.event.soldout`

Publish when an event has **no inventory left**. Every published room whose `tazkartiEventId` equals `eventId` receives a `post` command (the room ends) and an audit row `room.command` by `event-bridge`. Repeating it is harmless.

```json
{
  "id": "9a41f8b2-0c6d-4a0e-8f3d-52a1d3b7c9e4",
  "type": "tazkarti.event.soldout",
  "at": "2026-03-01T19:10:44.101Z",
  "data": { "eventId": "evt-48213" }
}
```

Publish it only when sold out really is final: it ends the rooms of the event.

### 13.2 What FlowGate emits (exchange `flowgate`)

Bind your own durable queue to exchange `flowgate` with the routing keys you need, for example `flowgate.visitor.notify` for the notification service and `flowgate.room.#` for dashboards. Dedupe on `id` (delivery is at-least-once). Notify and minute-stats ids are derived from the visitor or the room and minute, so a re-emit after a controller takeover carries the same `id`. A phase change may be emitted again after a takeover under a different `id`: ignore a transition whose `to` you already hold.

#### `flowgate.room.phase_changed`

Emitted by the flow controller whenever a room's phase changes (`idle`, `pre`, `queue`, `paused`, `post`, `dormant`; `from` is `null` for the first observation of a room).

```json
{
  "id": "6f1d7c2e-8a3b-5c4d-9e0f-1a2b3c4d5e6f",
  "type": "flowgate.room.phase_changed",
  "at": "2026-03-01T18:00:00.250Z",
  "data": { "roomId": "cup-final-2026", "from": "pre", "to": "queue", "tazkartiEventId": "evt-48213" }
}
```

#### `flowgate.room.stats.minute`

One per room per closed minute while the controller leads it (the same row as `room_stats_minute`, which the console reads). Counters are for the minute, gauges are at its end; `waitP50Sec` and `waitP95Sec` are `null` when nobody was redeemed in the minute.

```json
{
  "id": "c0a8e6d4-2f31-5b7a-8d90-3e4f5a6b7c8d",
  "type": "flowgate.room.stats.minute",
  "at": "2026-03-01T18:43:00.020Z",
  "data": {
    "roomId": "cup-final-2026",
    "minute": "2026-03-01T18:42:00.000Z",
    "enqueued": 18240,
    "redeemed": 598,
    "cancelled": 112,
    "completed": 431,
    "rejectedPow": 35,
    "rejectedCaptcha": 4,
    "rejectedRule": 220,
    "queueSize": 91210,
    "theta": 4503599627373000,
    "outflowTargetPerMin": 600,
    "outflowEffectivePerMin": 450,
    "redeemThrottled": 7,
    "waitP50Sec": 312,
    "waitP95Sec": 1180
  }
}
```

`theta` is an integer below 2^53 (cohort keys below 2^52, FIFO keys 2^52 + sequence): read it as a JSON number in a language with 64-bit integers or doubles, never as a 32-bit int. `outflowTargetPerMin` is the configured (or AIMD-effective) target and `outflowEffectivePerMin` what was actually admitted in the minute.

#### `flowgate.visitor.notify`

For **Tazkarti's notification service** (D13): FlowGate does not send push or SMS itself. It emits one event per opted-in visitor, once per `kind`, when the visitor is close to their turn. Only logged-in visitors can opt in, which is why `userId` is always set.

- `turn_near`: fewer than the room's `notify.leadSec` seconds of outflow separate the visitor from θ. `etaSec` is the estimated seconds until eligible.
- `eligible`: the visitor's turn has come (`etaSec` is 0). With `leadSec = 0` only this kind is sent.

```json
{
  "id": "3b9d5e7f-1c2a-5d4e-8f6a-7b8c9d0e1f2a",
  "type": "flowgate.visitor.notify",
  "at": "2026-03-01T18:51:20.400Z",
  "data": {
    "roomId": "cup-final-2026",
    "tazkartiEventId": "evt-48213",
    "userId": "u-77120",
    "kind": "turn_near",
    "etaSec": 118,
    "resumeUrl": "https://queue.tazkarti.com/r/cup-final-2026"
  }
}
```

Send the visitor to `resumeUrl` from the notification; the queue page takes it from there (the event carries no admission token: the visitor still redeems through the page). `order.completed` removes the visitor's notification opt-in.
