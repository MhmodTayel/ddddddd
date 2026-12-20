# Queue-it — Reverse Engineering from Public Connector/SDK Source Code

**Scope:** primary-source analysis of Queue-it's open-source "KnownUser V3" connectors (server-side SDKs and edge connectors), cloned read-only from https://github.com/queueit (public repos, shallow clones taken 2026-12-20). Nothing was executed.

**Repos analysed** (all paths below are relative to the repo root, e.g. `KnownUser.V3.Javascript/...` = https://github.com/queueit/KnownUser.V3.Javascript):

| Repo | Version string found | Role |
|---|---|---|
| `KnownUser.V3.Javascript` | `v3-javascript-3.7.10` (`src/UserInQueueService.ts:24`), npm `queueit-knownuser` 3.7.12 (`package.json`) | **Reference implementation (newest)**. The edge connectors embed it. |
| `KnownUser.V3.Java` | `v3-java-3.7.0` (`SDK/src/main/java/com/queue_it/connector/UserInQueueService.java:33`) | Older reference implementation (no IP binding, no enqueue token) |
| `KnownUser.V3.ASPNET` | `v3-aspnet-3.7.0` (`QueueIT.KnownUserV3.SDK/UserInQueueService.cs:36`) | Like Java |
| `KnownUser.V3.Python` | `v3-python-3.7.0` (`SDK/queueit_knownuserv3/user_in_queue_service.py:7`) | Like Java |
| `KnownUser.V3.PHP` | — | Like Java |
| `KnownUser.V3.Cloudflare` | `cloudflare-1.2.3` (`queueitHelpers.ts:3`) | Worker + Workers KV; uses npm `queueit-knownuser` |
| `KnownUser.V3.Akamai` | `akamai-3.0.11` (`queueitHelpers.ts:2`), bundled SDK `v3-javascript-3.7.10` (`sdk/queueit-knownuserv3-sdk.js:1082`) | EdgeWorker; also bundles the **QueueToken (enqueue token) library** |
| `KnownUser.V3.Fastly` | `fastly-2.0.2` (`src/helper.ts:5`), forked SDK `v3-javascript-3.6.2` (`src/sdk/UserInQueueService.ts:6`) | Compute (Wasm/JS) service |
| `KnownUser.V3.CloudFront` | `cloudfront-1.2.10` (`ViewerRequest/queueitHelpers.js:1`), bundled SDK `v3-javascript-3.7.8` (`ViewerRequest/sdk/queueit-knownuserv3-sdk.js:989`) | Lambda@Edge ViewerRequest + ViewerResponse |

Every README says these public copies are not the latest versions (for example `KnownUser.V3.Javascript/README.md:3`). The private versions may have more features.

Legend: **[CONFIRMED]** = the code shows it directly. **[INFERRED]** = my deduction about Queue-it's server side, which the connectors don't show.

---

## 0. Executive summary (architecture in one page)

1. **The connector runs a stateless "admission check" on the customer's own servers.** It runs inside the customer's web server or CDN edge on every protected request. It makes **no call to Queue-it per request**. Its only remote dependency is the *integration configuration* (triggers and actions), which it fetches or receives in the background and caches. **[CONFIRMED]**: the only outbound HTTP calls in any connector are config fetches (Section 9).
2. **Trust is a shared secret per customer.** Each customer has a ~72-character `secretKey` (`KnownUser.V3.Javascript/README.md:48`). The Queue-it queue engine signs a **`queueittoken`** with HMAC-SHA256. The connector verifies the signature, checks expiry and checks the waiting-room ID. It then mints its own HMAC-signed **session cookie** (`QueueITAccepted-SDFrts345E-V3_{eventId}`) that holds the user's admission. **[CONFIRMED]**
3. **The queue itself lives on Queue-it's domain** (`{customerId}.queue-it.net` or a custom `QueueDomain`). The connector only issues 302 redirects there with `c`, `e`, `t`, `cver`, `man`, `ver`, `kupver`, `cid`, `l` and optionally `enqueuetoken`. When the user is admitted, the queue redirects back to the target URL `t` with `?queueittoken=...`. **[CONFIRMED for the URL shape; INFERRED for queue internals]**
4. **There is a split between control plane and data plane.** The "GO Queue-it Platform" (control plane) publishes a versioned JSON integration config. Connectors either *pull* it from `https://{cid}.queue-it.net/status/integrationconfig/secure/{cid}` with an `api-key` header (polling about every 5 minutes), or have it *pushed* by GO to an edge KV store (Cloudflare KV over an HMAC-authenticated POST; Akamai EdgeKV via the Akamai API). **[CONFIRMED]**
5. **Failure mode is fail-open.** On any exception (bad config, config download failure, missing secret), the connector lets the request through and adds the header `x-queueit-failed: true`. **[CONFIRMED in README patterns and edge code]**
6. **Optional hardening:** IP binding (`hip` = HMAC of the client IP) in token and cookie; invite-only/"enqueue token" (`enqueuetoken`, an encrypted and signed QT1 token, AES-256-CBC plus SHA-256); and a short token lifetime (`ts`). **[CONFIRMED]**

---

## 1. KnownUser request flow and decision tree

### 1.1 Public API surface [CONFIRMED]

From `KnownUser.V3.Javascript/src/KnownUser.ts`:

| Method | Lines | Purpose |
|---|---|---|
| `validateRequestByIntegrationConfig(currentUrlWithoutQueueITToken, queueitToken, integrationsConfigString, customerId, secretKey, contextProvider)` | 277-345 | Main entry point. Parses the config JSON, runs the trigger evaluator, then dispatches to Queue, Cancel or Ignore. |
| `resolveQueueRequestByLocalConfig(targetUrl, queueitToken, queueConfig, customerId, secretKey, ctx)` | 251-275 | "Inline" mode. The caller supplies `QueueEventConfig` directly, without triggers. |
| `cancelRequestByLocalConfig(...)` | 347-371 | Inline cancel |
| `extendQueueCookie(eventId, cookieValidityMinute, cookieDomain, isHttpOnly, isSecure, secretKey, ctx)` | 227-249 | Re-issues the session cookie with a fresh IssueTime (sliding session) |
| Constants `QueueITTokenKey="queueittoken"`, `QueueITDebugKey="queueitdebug"`, `QueueITAjaxHeaderKey="x-queueit-ajaxpageurl"` | 10-12 | |

The same API exists in Java (`KnownUser.V3.Java/SDK/src/main/java/com/queue_it/connector/KnownUser.java:19-21`) and ASP.NET (`KnownUser.V3.ASPNET/QueueIT.KnownUserV3.SDK/KnownUser.cs:45-46`).

The context abstraction that every platform port implements is in `KnownUser.V3.Javascript/src/ConnectorContextProvider.ts`:
- `IHttpRequest`: `getUserAgent`, `getHeader`, `getAbsoluteUri`, `getUserHostAddress`, `getCookieValue`, `getRequestBodyAsString` (lines 1-13).
- `IHttpResponse.setCookie(name, value, domain, expiration(unix s), isHttpOnly, isSecure)` (lines 15-23).
- `IConnectorContextProvider`: `getHttpRequest`, `getHttpResponse`, `getCryptoProvider`, `getEnqueueTokenProvider` (lines 25-33).
- `ICryptoProvider.getSha256Hash(secretKey, plaintext)` (line 35) and `IEnqueueTokenProvider.getEnqueueToken(waitingRoomId)` (line 39).

=> The core is **platform-neutral, synchronous and pure**: request in, decision plus cookie writes out. Crypto is injected, which is why edge runtimes can plug in `js-sha256`.

### 1.2 `validateRequestByIntegrationConfig` [CONFIRMED]

`KnownUser.V3.Javascript/src/KnownUser.ts:277-345`:

1. `ConnectorDiagnostics.verify(customerId, secretKey, queueitToken, ctx)` (line 289; implementation `src/QueueITHelpers.ts:193-224`). If the token has `rt_debug` it may return a diagnostics redirect (see Section 7).
2. If debug is enabled, record debug entries (SdkVersion, PureUrl, QueueitToken, OriginalUrl, ServerUtcTime, RequestIP, Via, Forwarded, X-Forwarded-For/Host/Proto) (lines 294-301, 37-47).
3. `JSON.parse(integrationsConfigString)` (line 303). It throws if the config is empty or invalid, or if `Version` is missing (lines 307-310).
4. `IntegrationEvaluator.getMatchedIntegrationConfig(config, url, request)` (lines 312-317). This is a **first match wins** walk over `Integrations[]` and then `Triggers[]` (`src/IntegrationConfig/IntegrationConfigHelpers.ts:19-26`).
5. No match: returns an empty `RequestValidationResult` (all nulls), which means "continue" (line 323).
6. Otherwise it switches on `ActionType` (lines 325-337):
   - `"Queue"` goes to `handleQueueAction` (lines 156-194).
   - `"Cancel"` goes to `handleCancelAction` (lines 196-216).
   - Anything else (`"Ignore"`) goes to `handleIgnoreAction` (lines 218-225). This returns `actionType="Ignore"` with no redirect, so the request continues. Its only side effect is that the request is *not* processed by later integrations.
7. `finally` always writes the `queueitdebug` cookie when debug entries exist (line 343).

### 1.3 Queue action [CONFIRMED]

`handleQueueAction` (`KnownUser.ts:156-194`):
- Target URL selection by `RedirectLogic` (lines 167-177):
  - `"ForcedTargetUrl"` uses `matchedConfig.ForcedTargetUrl`.
  - `"EventTargetUrl"` uses `""` (no `t` parameter, so the queue uses the target URL configured on the event/waiting room server-side) **[INFERRED]**.
  - default (`"AllowTParameter"` in practice **[INFERRED name]**) uses the current URL. For AJAX calls it uses the decoded `x-queueit-ajaxpageurl` header value instead (`generateTargetUrl`, lines 29-35).
- Builds `QueueEventConfig(EventId, LayoutName, Culture, QueueDomain, ExtendCookieValidity, CookieValidityMinute, CookieDomain, IsCookieHttpOnly, IsCookieSecure, Version, Name)` (lines 179-191).
- Validates that customerId, secretKey, eventId and queueDomain are present and that `cookieValidityMinute > 0` (lines 94-105).
- Calls `UserInQueueService.validateQueueRequest` (`src/UserInQueueService.ts:164-228`):

```
state = cookieRepo.getState(eventId, cookieValidityMinute, secretKey, validateTime=true)
if state.isValid:
    if state.isStateExtendable() (no FixedValidityMins) && config.extendCookieValidity:
        re-store cookie (new IssueTime)                         -> sliding session
    return Queue result, no redirect (user is admitted)          [lines 173-193]
params = extractQueueParams(queueittoken)
if params:
    v = validateToken(config, params, secretKey)                 [297-323]
    if valid: store cookie from token; return Queue result, no redirect   [29-54]
    else:     redirect to https://{queueDomain}/error/{code}/?...         [56-89]
elif state.isBoundToAnotherIp:
    redirect to https://{queueDomain}/error/connector/sessionstate/?...&icr=...
else:
    redirect to https://{queueDomain}/?c=..&e=..&t=..             [91-118]
if state.isFound && !tokenValid: delete cookie (expires=0)       [218-224]
```

Java version: `KnownUser.V3.Java/SDK/src/main/java/com/queue_it/connector/UserInQueueService.java:41-86`. It is the same flow without the IP-binding branch.

### 1.4 Cancel action [CONFIRMED]

`UserInQueueService.validateCancelRequest` (`src/UserInQueueService.ts:230-275`):
- `getState(eventId, -1, secretKey, validateTime=false)`. Expiry is not checked (comment on line 235).
- If the cookie is valid: delete the cookie, then redirect to
  `https://{queueDomain}/cancel/{customerId}/{eventId}[/{queueId}]?c=..&e=..&ver=..&cver=..&man=..&r={encodedTargetUrl}` (lines 244-257).
  Note that it uses **`r=`** (return URL), not `t=`.
- If the cookie is invalid or missing: return a Cancel result with no redirect, so the request continues.
- **[INFERRED]** The server-side `/cancel/...` endpoint marks the queueId as cancelled or releases its slot (for example "logout / end session" so the next visitor can be admitted under "outflow" accounting), then redirects to `r`.

### 1.5 Ignore action [CONFIRMED]
`UserInQueueService.getIgnoreResult` (`src/UserInQueueService.ts:292-295`) returns `ActionType "Ignore"` with no redirect. It is used to exempt paths (for example the checkout callback) because the first matching integration wins.

### 1.6 Extend cookie [CONFIRMED]
`KnownUser.extendQueueCookie` (`KnownUser.ts:227-249`) calls `cookieRepo.reissueQueueCookie` (`src/UserInQueueStateCookieRepository.ts:242-273`), which validates the cookie and re-creates it with a new `IssueTime` while keeping queueId, fixed validity, redirectType and hip.
- **Bug spotted:** line 256 does `if (!this.isCookieValid(...)) return;`, but `isCookieValid` returns an enum (`CookieValidationResult`, lines 9-17). Only `NotFound` (=0) is falsy, so expired, hash-mismatched and similar cookies would still be re-issued. Java does it correctly (returns a boolean, `UserInQueueStateCookieRepository.java:206`). This is a useful lesson: use explicit result types.

### 1.7 Host integration pattern (README) [CONFIRMED]

`KnownUser.V3.Javascript/README.md:18-128`. The same pattern appears in every connector:
1. Skip `HEAD` and `OPTIONS` (lines 29-31).
2. Read `queueittoken` from the query string. Edge connectors also accept the header **`x-queueittoken`** (Cloudflare `requestResponseHandler.ts:131-139`, Akamai `main.ts:143-151`, CloudFront `ViewerRequest/index.js:124-132`). This is the mobile/API path.
3. Strip the token from the URL with the regex `([\?&])(queueittoken=[^&]*)`. That URL is used both for trigger matching and as the return target (README lines 56-58 warn that it must be exactly the browser URL, so fix it up behind load balancers).
4. If `doRedirect()`:
   - Set no-cache headers `Cache-Control: no-cache, no-store, must-revalidate, max-age=0`, `Pragma: no-cache`, `Expires: Fri, 01 Jan 1990 00:00:00 GMT` (lines 66-70).
   - For AJAX: respond 200 with header `x-queueit-redirect: <URL-encoded queue URL>` plus `Access-Control-Expose-Headers: x-queueit-redirect` (lines 72-77).
   - Otherwise: respond 302 to the queue URL.
5. Else, if the URL contained a token and actionType is `Queue`, respond **302 to the same URL without the token** "to avoid sharing of user specific token" (lines 90-93). The cookie is already set on this response.
6. `catch`: log the error, set `x-queueit-failed: true` and **let the user continue** (fail-open) (lines 103-109).
7. Always set `x-queueit-connector: <name>` (`nodejs`, `cloudflare`, `akamai`, `cloudfront`, ...) (line 36).

### 1.8 Decision tree (consolidated)

```
request
 ├─ OPTIONS/HEAD & ignore-enabled ───────────────────────────► pass through
 ├─ token rt=debug? ─ customerId/secret missing ─────────────► 302 api2.queue-it.net/diagnostics/connector/error/?code=setup
 │                  ├─ bad hash ─────────────────────────────► 302 {cid}.api2.queue-it.net/{cid}/diagnostics/connector/error/?code=hash
 │                  ├─ ts expired ───────────────────────────► ...?code=timestamp
 │                  └─ ok → debug mode on (queueitdebug cookie)
 ├─ config parse error / exception ──────────────────────────► pass through + x-queueit-failed:true  (fail-open)
 ├─ no trigger match ────────────────────────────────────────► pass through
 ├─ Ignore ──────────────────────────────────────────────────► pass through
 ├─ Cancel ─ valid cookie ─► delete cookie, 302 {qd}/cancel/{cid}/{eid}/{qid}?...&r=target
 │          └ else ────────► pass through
 └─ Queue
     ├─ valid cookie (hash, eventId, not expired, IP match) ─► pass (re-issue cookie if sliding)
     ├─ token present
     │    ├─ valid (hash, eventId, ts ≥ now, hip match) ─────► set cookie; pass  (+302 to strip token)
     │    └─ invalid ────────────────────────────────────────► 302 {qd}/error/{hash|eventid|timestamp|ip}/?...&queueittoken=..&ts=now&t=..
     ├─ cookie bound to another IP ──────────────────────────► 302 {qd}/error/connector/sessionstate/?...&icr=...
     └─ nothing ─────────────────────────────────────────────► 302 https://{qd}/?c=&e=&ver=&cver=&man=[&cid=][&l=][&enqueuetoken=]&t=  (+&kupver= on edge)
   (any found-but-invalid cookie is deleted)
```

---

## 2. The `queueittoken` (queue → site admission token)

### 2.1 Grammar [CONFIRMED]

`KnownUser.V3.Javascript/src/QueueITHelpers.ts:78-148`:
- Groups are separated by `~` (`KeyValueSeparatorGroupChar`, line 88). Key and value are separated by `_` (`KeyValueSeparatorChar`, line 87).
- A group that does not split into exactly 2 parts is skipped (lines 100-104). **Values therefore can't contain `_` or `~`.** Unknown keys are ignored (switch, lines 106-141).
- `queueITTokenWithoutHash` = the full token with the substring `~h_{hash}` removed (lines 144-145). **The HMAC covers every other field in its original order, including unknown ones.** This makes the token forward-compatible and extensible.

Example tokens from the tests:
- `e_eventid~q_f8757c2d-34c2-4639-bef2-1736cdd30bbb~ri_34678c2d-34c2-4639-bef2-1736cdd30bbb~ts_1797033600~ce_False~cv_3~rt_DirectLink~h_5ee2babc...e326` (`KnownUser.V3.Java/SDK/src/test/java/com/queue_it/connector/UserInQueueServiceTest.java:516`, `KnownUser.V3.ASPNET/QueueIT.KnownUserV3.SDK.Tests/UserInQueueServiceTest.cs:352`)
- `ts_1480593661~cv_10~ce_false~q_944c1f44-...~c_customerid~e_eventid~rt_disabled~h_...` (`KnownUser.V3.ASPNET/QueueIT.KnownUserV3.SDK.Tests/UrlParameterProviderTest.cs:11`)
- Test generator: `e_{eid}~ts_{ts}~ce_{bool}~q_{qid}[~cv_{n}][~rt_{type}][~hip_{hmac(ip)}]~h_{hmac(all-before)}` (`KnownUser.V3.Javascript/test/UserInQueueServiceTest.js:26-36`)

### 2.2 Fields

| Key | Meaning | Parsed by SDK | Evidence |
|---|---|---|---|
| `e` | Event / waiting room ID | yes; must equal config eventId (JS: exact match `UserInQueueService.ts:306`; Java: case-insensitive `UserInQueueService.java:180`) | `QueueITHelpers.ts:83,124-126` |
| `q` | QueueId: a per-visitor GUID ("user's unique queue identifier", `KnownUser.V3.Fastly/README.md:25`) | yes; stored in cookie | `QueueITHelpers.ts:84,132-134` |
| `ts` | **Expiry** timestamp (Unix seconds). Token invalid if `ts < now` | yes | `QueueITHelpers.ts:80,110-116`; check `UserInQueueService.ts:309`; README "timestamp of how long this redirect is valid" (`KnownUser.V3.Fastly/README.md:26`) |
| `cv` | Cookie validity minutes. If present, stored as **FixedValidityMins**, so the session is *fixed* (not sliding) | yes | `QueueITHelpers.ts:81,117-123`; `UserInQueueService.ts:35-44` |
| `ce` | "Extendable cookie" boolean | parsed, **never used in any decision** | `QueueITHelpers.ts:127-131` (no consumers; same in Java `QueueITHelpers.java:186`) |
| `rt` | Redirect type (how the user got admitted). Observed values: `queue`, `Queue`, `idle`, `disabled`, `DirectLink`, `debug` (tests); lowercased into the cookie | yes; `debug` triggers diagnostics | `QueueITHelpers.ts:85,135-137,203`; `UserInQueueStateCookieRepository.ts:126` |
| `hip` | Hashed IP = HMAC-SHA256(secretKey, clientIp) hex. If present, the client IP must match | yes (JS ≥3.7.x only) | `QueueITHelpers.ts:86,138-140`; `UserInQueueService.ts:312-320` |
| `h` | HMAC-SHA256(secretKey, tokenWithoutHash) as lowercase hex | yes | `QueueITHelpers.ts:82,107-109` |
| `c` | Customer ID | ignored (covered by hash) | test token above |
| `ri` | Probably a request ID or redirect ID (GUID) **[INFERRED]** | ignored (covered by hash) | test token above |

`rt` values: the code confirms only `queue`, `idle`, `disabled`, `DirectLink` and `debug` (all in tests; there are no branches on them outside tests apart from `debug`). Values like `safetynet` and `afterevent` **do not appear anywhere in these repos**. **[INFERRED]** `idle` means the waiting room was in idle/pre-queue-off mode and the user passed straight through. `disabled` means the queue was disabled and the user passed. `DirectLink` means admitted via a direct link. `queue` means admitted through the normal queue. The connector treats every `rt` identically except `debug`. The value is only echoed into the cookie and the result (`RequestValidationResult.redirectType`), so customer code can branch on it.

### 2.3 Hash algorithm [CONFIRMED]
- **HMAC-SHA256**, key = UTF-8 bytes of the customer's secretKey, message = UTF-8 token string without the hash, output = **lowercase hex**.
  - Java: `Mac.getInstance("HmacSHA256")` with `String.format("%1$02x")` (`KnownUser.V3.Java/SDK/src/main/java/com/queue_it/connector/QueueITHelpers.java:198-218`).
  - Node: `crypto.createHmac('sha256', secretKey).update(plaintext).digest('hex')` (`KnownUser.V3.Javascript/README.md:138-143`).
  - Cloudflare/Akamai use `js-sha256` `sha256.hmac(secretKey, str)` (`KnownUser.V3.Cloudflare/queueitHelpers.ts:16-18`, `KnownUser.V3.Akamai/akamaiCryptoProvider.ts:6-8`).
  - CloudFront uses `createHmac('sha256')` (`KnownUser.V3.CloudFront/ViewerRequest/cloudFrontHttpContextProvider.js:8`).
  - Fastly uses `hmacString` (`KnownUser.V3.Fastly/src/sdk/helpers/crypto.ts:334`).
- Comparisons use plain `!==`/`equals`, **not constant-time** (`UserInQueueService.ts:303`; Java compares with `toUpperCase()` on both sides, `UserInQueueService.java:176`).
- The secret key is 72 characters ("Your 72 char secret key", `KnownUser.V3.Javascript/README.md:48`). It is the same key for token HMAC, cookie HMAC, IP hashing, enqueue-token encryption and config-push HMAC.

### 2.4 Validation steps, in order [CONFIRMED]
`UserInQueueService.validateToken` (`KnownUser.V3.Javascript/src/UserInQueueService.ts:297-323`):
1. hash, then error code `hash`
2. eventId equality, then error code `eventid`
3. `ts < now`, then error code `timestamp`
4. if `hip` and client IP are both present: `HMAC(secret, clientIp) == hip`, then error code `ip` with details `ip,cip:{bin2hex(clientIp)},hip:{hip}`

Error codes enum: `InvalidTokenErrorCode { Hash="hash", WaitingRoomId="eventid", Expired="timestamp", IpBindingMismatch="ip" }` (lines 16-21).

### 2.5 Replay considerations [CONFIRMED + INFERRED]
- The token is a **bearer token** that stays valid until `ts`. The connector keeps no "used token" store, so it is replayable within the window by anyone who obtains the URL, unless `hip` binds it to an IP. **[CONFIRMED]**: there is no nonce cache anywhere.
- Mitigations in the code: the 302 that strips the token from the URL (README line 90); optional IP binding; the eventId check (a token for room A can't unlock room B); and the target URL is not in the token, so a token works on any URL protected by the same eventId.
- **[INFERRED]** Server side, Queue-it probably keeps `ts` short (minutes) and can detect a queueId used many times through its own analytics. The connector does not report usage, though, so any "one-time use" enforcement would have to happen on the queue side (e.g. issuing the redirect only once per queueId).

---

## 3. The session cookie `QueueITAccepted-SDFrts345E-V3_{eventId}`

### 3.1 Name and attributes [CONFIRMED]
- Name: `"QueueITAccepted-SDFrts345E-V3" + "_" + eventId` (`KnownUser.V3.Javascript/src/UserInQueueStateCookieRepository.ts:69-76`; Java `UserInQueueStateCookieRepository.java:39`). There is **one cookie per waiting room**.
- Browser expiry: **now + 1 day** (JS `UserInQueueStateCookieRepository.ts:144-146`; Java `setMaxAge(24*60*60)`, `UserInQueueStateCookieRepository.java:71`). The *logical* validity is enforced server-side from IssueTime (see 3.3).
- `path=/`. `domain=` the configured `CookieDomain` (optional, e.g. `.my-shop.com`, README line 250). `HttpOnly` and `Secure` follow the config flags `IsCookieHttpOnly` and `IsCookieSecure` (default false) (`KnownUser.ts:187-188`; Java `KnownUser.java:447-448`; Cloudflare `contextProvider.ts:88-107`).
- **No `SameSite` attribute is set by any connector.** A case-insensitive grep for `samesite` across all repos finds nothing.
- The value is URL-encoded when written (`encodeURIComponent` on the edges; `URLEncoder` in Java) and decoded when read.
- Deletion = the same name with an empty value and expiration 0 (`UserInQueueStateCookieRepository.ts:233-240`).

### 3.2 Value format [CONFIRMED]
`&`-separated `key=value` pairs (`QueueITHelpers.ts:150-174`), in this order (`UserInQueueStateCookieRepository.ts:117-142`):

| Key | Value |
|---|---|
| `EventId` | event ID (original case) |
| `QueueId` | queueId from the token |
| `FixedValidityMins` | only if the token had `cv` |
| `RedirectType` | `rt`, lowercased |
| `IssueTime` | Unix seconds, set at cookie creation or re-issue |
| `Hip` | only if the token had `hip` |
| `Hash` | `HMAC-SHA256(secret, eventId.toLowerCase() + queueId + fixedValidityMins + redirectType.toLowerCase() + issueTime + hip)` hex |

Example: `EventId=e1&QueueId=6cf2...&FixedValidityMins=3&RedirectType=queue&IssueTime=1700000000&Hip=ab12..&Hash=9f...`

Model keys: `UserInQueueStateCookieRepository.ts:32-40`. Hash function: lines 275-291. Java builds the same string without `Hip` and without lowercasing (`UserInQueueStateCookieRepository.java:73-86`).

- **Quirk:** JS hashes `eventId.toLowerCase()` on create (line 135) but recomputes with the *stored* EventId (original case) on validation (line 196). A mixed-case eventId would therefore fail validation. **[INFERRED]** Queue-it event IDs are canonically lowercase.
- The cookie holds no user identity beyond queueId, and nothing is encrypted. It is integrity-protected only.

### 3.3 Validation [CONFIRMED]
`isCookieValid` (`UserInQueueStateCookieRepository.ts:188-231`):
1. Recompute the hash, then `HashMismatch`.
2. Case-insensitive eventId match, then `WaitingRoomMismatch`.
3. If `validateTime`: `validity = FixedValidityMins ?? config.CookieValidityMinute`, `IssueTime + validity*60 < now`, then `Expired`.
4. If the cookie has `Hip` and the client IP is known: `HMAC(secret, ip) != Hip`, then `IpBindingMismatch`.

States: `NotFound, Expired, WaitingRoomMismatch, HashMismatch, Error, Valid, IpBindingMismatch` (lines 9-17).

### 3.4 Sliding vs fixed validity [CONFIRMED]
- **Sliding:** the cookie has no `FixedValidityMins` and the integration's `ExtendCookieValidity=true`. Then every validated request **re-issues** the cookie with a new IssueTime (`UserInQueueService.ts:174-184`; `isStateExtendable` = valid && no fixed minutes, `UserInQueueStateCookieRepository.ts:316-318`). Session = "N minutes of inactivity".
- **Fixed:** the token carried `cv_N`, so the cookie stores `FixedValidityMins=N`. It is never extended automatically, and the validity comes from the token (that is, from the waiting-room server config), overriding the connector config.
- `CookieValidityMinute` in the integration config is the default (sliding) session length (`IntegrationConfigModel.ts:10`).
- **[INFERRED]** The server decides per waiting room whether the session is fixed (it sends `cv`) or controlled by the connector config (no `cv`).

### 3.5 "icr" (invalid cookie reason) diagnostics [CONFIRMED]
On error redirects, JS ≥3.7 appends `icr=` with comma-separated details (`QueueITHelpers.ts:227-305`; used in `UserInQueueService.ts:72,146-148`): `hash,h:{storedHash}`, `expired`, `error`, `ip,cip:{hex(clientIp)},hip:{hip}`, plus `r:{redirectType}`, `q:{queueId}` and `st:{now ms}` when a cookie was found (`UserInQueueStateCookieRepository.ts:320-354`). The test expectation is `icr=ip,hip:...,cip:...,q:queueId,st:...` (`KnownUser.V3.Javascript/test/UserInQueueServiceTest.js:166-173`). The client IP is hex-encoded (`Utils.bin2hex`, `QueueITHelpers.ts:46-62`), which is obfuscation rather than encryption.
- Minor bug: the `Error` case calls `setErrorDetails()` without passing `result` (`UserInQueueStateCookieRepository.ts:334`).

---

## 4. Redirect URLs to the queue

### 4.1 Construction [CONFIRMED]
`generateRedirectUrl(queueDomain, uriPath, query)` returns `https://{queueDomain}/{uriPath}?{query}`. The scheme is **always https** (`UserInQueueService.ts:157-162`; Java `UserInQueueService.java:166-171`).

Query builder `getQueryString` (`UserInQueueService.ts:120-155`):

| Param | Value | Condition |
|---|---|---|
| `c` | customerId (encoded) | always |
| `e` | eventId | always |
| `ver` | SDK version, e.g. `v3-javascript-3.7.10` | always |
| `cver` | integration config `Version` (int); `-1`/undefined for inline config | always |
| `man` | matched action name (`IntegrationConfigModel.Name`; `unspecified` for inline) | always |
| `cid` | culture (e.g. `da-DK`) | if set |
| `l` | layout name | if set |
| `icr` | invalid cookie reason | error results only |
| `enqueuetoken` | enqueue token (not URL-encoded) | if an `IEnqueueTokenProvider` returns one |
| `t` | URL-encoded target URL (RFC 3986 strict: also encodes `!'()*`, `QueueITHelpers.ts:11-20`) | queue and error, if a target exists |
| `queueittoken`, `ts` | original token (raw) and the current time | error results only (`UserInQueueService.ts:65,75`) |
| `r` | return URL | cancel only |
| `kupver` | connector platform version, e.g. `cloudflare-1.2.3`, `akamai-3.0.11`, `cloudfront-1.2.10`, `fastly-2.0.2` | appended by edge connectors (`KnownUser.V3.Cloudflare/queueitHelpers.ts:20-22`, `KnownUser.V3.Akamai/queueitHelpers.ts:6-8`, `KnownUser.V3.CloudFront/ViewerRequest/queueitHelpers.js:3-5`, `KnownUser.V3.Fastly/src/helper.ts:11-13`) |

Paths on the queue domain:
- `/` : enter or resume queue (`getQueueResult`, `UserInQueueService.ts:91-118`)
- `/error/{hash|eventid|timestamp|ip|connector/sessionstate}/` : error page (lines 56-89; tests `KnownUser.V3.Javascript/test/UserInQueueServiceTest.js:166,195,375,487,520`)
- `/cancel/{customerId}/{eventId}[/{queueId}]` : cancel (lines 252-257)

Example:
`https://mycust.queue-it.net/?c=mycust&e=flashsale&ver=v3-javascript-3.7.10&cver=12&man=Protect%20Shop&cid=en-US&l=MyLayout&t=https%3A%2F%2Fshop.example.com%2Fproduct%3Fid%3D1&kupver=cloudflare-1.2.3`

### 4.2 Queue domain conventions [CONFIRMED + INFERRED]
- The default queue domain is `{customerId}.queue-it.net` (README "xxx.queue-it.net", `KnownUser.V3.Javascript/README.md:249`; Fastly backend host `{customerId}.queue-it.net`, `KnownUser.V3.Fastly/src/integrationConfigProvider.ts:104-106`). The config carries `QueueDomain`, so customers can use a CNAME such as `queue.myshop.com` **[INFERRED]**.
- **[INFERRED]** The queue front end is multi-tenant, routed by host subdomain (customerId). Customer-specific config endpoints live on the same host (`/status/integrationconfig/...`). The `api2.queue-it.net` hosts serve diagnostics. `static.queue-it.net` serves client JS (`KnownUser.V3.Fastly/README.md:128-134`).
- **[INFERRED]** `c` and `e` identify the tenant and waiting room. `t` is where to send the user back. The queue page assigns a `queueId` (GUID), keeps the user waiting, and on admission redirects to `t` (or the event's default target) with `?queueittoken=...` (or `&queueittoken=`). The server signs the token with the same per-customer secret, so the **queue engine holds every customer's secret key**.

### 4.3 Enqueue token / invite-only [CONFIRMED]
- `IEnqueueTokenProvider.getEnqueueToken(waitingRoomId)` (`ConnectorContextProvider.ts:39-41`) is called in `getQueueResult` (`UserInQueueService.ts:96-97`). The result is added as `enqueuetoken=` (lines 150-152).
- Akamai implements it (`KnownUser.V3.Akamai/akamaiEnqueueTokenProvider.ts:30-50`), controlled by the PMUSER variables `PMUSER_QUEUEIT_GENERATE_EQTOKEN`, `PMUSER_QUEUEIT_EQTOKEN_VALIDITY` (default **240000 ms = 4 minutes**, minimum 30000; `main.ts:42-52`) and `PMUSER_QUEUEIT_NO_KEY` (`queueitHelpers.ts:27-38`).
- README: "An enqueue token can be used for allowing access to waiting room(s). Any user without it can't join the queue … The waiting room should be configured to require token … If you are using invite-only WRs simultaneously … set PMUSER_QUEUEIT_NO_KEY to true and in your waitingroom set 'Require user identification key' to Disabled" (`KnownUser.V3.Akamai/README.md:74-81`). The token library is `QueueToken.V1.JavaScript` (line 76).

**QueueToken "QT1" format** [CONFIRMED], from `KnownUser.V3.Akamai/sdk/queueToken.js`:
- `token = base64url(headerJSON) + "." + base64url(encryptedPayload) + "." + base64url(SHA256(header + "." + payload + secretKey))` (`Generate`, lines 422-452; `Token` getter, lines 367-373; `ShaHashing.GenerateHash` = **plain SHA-256 of tokenString concatenated with secretKey, not HMAC**, lines 250-253).
- Header JSON (`HeaderDto.Serialize`, lines 1610-1631): `{"typ":"QT1","enc":"AES256","iss":<issued ms>,"exp":<expires ms, omitted if max>,"ti":<tokenIdentifier UUID, optional "prefix~uuid">,"c":<customerId>,"e":<eventId>,"ip":<client ip>,"xff":<x-forwarded-for>}`. `TokenVersion.QT1` is at line 1677 and `EncryptionType.AES256` at line 1583.
- Payload JSON (`PayloadDto.Serialize`, lines 1642-1652): `{"r":<relativeQuality>,"k":<key = user identification key>,"cd":{custom data}}`. It is **AES-256-CBC encrypted**, with `key = SHA256(utf8(secretKey))` (`Utils.generateKey`, line 165) and `IV = MD5(utf8(tokenIdentifier))[0..16]` (`Utils.generateIV`, line 169).
- Base64 is URL-safe (`+`→`-`, `/`→`_`, lines 1001-1002) with padding handling (lines 944-1005).
- `Parse` verifies the hash, then decodes the header and decrypts the payload (lines 453-494).
- Akamai sets `k` = a random UUID unless `NoKey` (`akamaiEnqueueTokenProvider.ts:35-38`), and the IP comes from `PMUSER_TRUE_CLIENT_IP`.
- **[INFERRED]** The queue server validates enqueue tokens (signature, `exp`, `e`, maybe `ip`) before allowing someone into an "invite-only / token-required" waiting room. `k` is the "user identification key", used to de-duplicate or limit one queue entry per key. `r` ("relative quality") likely lets the customer pass a priority or quality signal into the queue (for example bot score) **[speculative]**.
- Quirk: `_customData` is built as a malformed string `{ ,"cd":"..."}` and passed as a *key* to `WithCustomData(key, value)` (`akamaiEnqueueTokenProvider.ts:26,33`), so custom data is effectively broken in this public version.

---

## 5. Integration configuration ("Triggers and Actions")

### 5.1 Schema [CONFIRMED]
`KnownUser.V3.Javascript/src/IntegrationConfig/IntegrationConfigModel.ts`, Java `integrationconfig/*.java`, Fastly decoder `KnownUser.V3.Fastly/src/sdk/IntegrationConfig/CustomerIntegrationDecodingHandler.ts:9-56`:

```jsonc
{
  "Description": "string",            // Fastly decoder only (line 15)
  "Version": 12,                      // int; required (KnownUser.ts:309); sent as cver
  "Integrations": [                   // ordered, first match wins ("sorted list", Java CustomerIntegration.java:5)
    {
      "Name": "Protect checkout",     // sent as man=
      "ActionType": "Queue" | "Cancel" | "Ignore",
      "EventId": "flashsale",
      "QueueDomain": "mycust.queue-it.net",
      "CookieDomain": ".shop.com",
      "IsCookieHttpOnly": false,
      "IsCookieSecure": false,
      "ExtendCookieValidity": true,
      "CookieValidityMinute": 20,
      "LayoutName": "...",            // l=
      "Culture": "en-US",             // cid=
      "RedirectLogic": "AllowTParameter" | "ForcedTargetUrl" | "EventTargetUrl",
      "ForcedTargetUrl": "https://...",
      "Triggers": [
        {
          "LogicalOperator": "And" | "Or",
          "TriggerParts": [
            {
              "ValidatorType": "UrlValidator" | "CookieValidator" | "UserAgentValidator" | "HttpHeaderValidator" | "RequestBodyValidator",
              "Operator": "Equals" | "Contains" | "EqualsAny" | "ContainsAny",
              "ValueToCompare": "string",
              "ValuesToCompare": ["a","b"],
              "IsNegative": false,
              "IsIgnoreCase": true,
              "UrlPart": "PagePath" | "PageUrl" | "HostName",   // UrlValidator
              "CookieName": "...",                              // CookieValidator
              "HttpHeaderName": "..."                           // HttpHeaderValidator
            }
          ]
        }
      ]
    }
  ]
}
```
`"AllowTParameter"` is my name for the default branch. The code only checks for `ForcedTargetUrl` and `EventTargetUrl` (`KnownUser.ts:167-177`).

Enumerations: `IntegrationConfigModel.ts:49-79`; Java `integrationconfig/Constants.java`.

### 5.2 Evaluation semantics [CONFIRMED]
`IntegrationConfigHelpers.ts`:
- Integrations are evaluated in order, and within each, the Triggers. The **first trigger that matches returns its integration** (lines 19-26). Triggers inside one integration are therefore OR'ed.
- Inside a trigger, parts are combined with `And` or `Or` (lines 29-44). A trigger part with an unknown validator evaluates to `false` (lines 46-61).
- URL parts are extracted with an RFC 3986 regex: `HostName` = authority (it includes the port), `PagePath` = path, `PageUrl` = the whole URL with the token removed (lines 64-103).
- Operators (lines 160-230):
  - `Contains` with `"*"` matches any non-empty value (lines 183-184).
  - `IsIgnoreCase` uses `toUpperCase` on both sides.
  - `IsNegative` inverts the result.
  - `EqualsAny` and `ContainsAny` loop over `ValuesToCompare` and return `!isNegative` on the first hit.
  - There is **no regex operator** in V3.
- `RequestBodyValidator` checks the request body string. Edges limit it: Cloudflare reads at most **2048 chars** (`KnownUser.V3.Cloudflare/requestResponseHandler.ts:36-39`). Akamai reads the `PMUSER_REQ_BODY` variable (`akamaiContextProvider.ts:87-89`). CloudFront reads `request.body.data` (base64), which needs "Include body" (`cloudFrontHttpContextProvider.js:104-114`, README line 66). The feature must be enabled in GO ("experimental", `KnownUser.V3.Javascript/README.md:337-341`).

### 5.3 Distribution: pull vs push [CONFIRMED]

| Mechanism | Endpoint / store | Auth | Cache / refresh | Evidence |
|---|---|---|---|---|
| Server pull (Java/.NET samples) | `GET https://{cid}.queue-it.net/status/integrationconfig/secure/{cid}` | header `api-key: {apiKey}`, `User-Agent: queueit-connector` | background timer every **5 min**, 5 retries (200 ms×n at init, 5 s later), 4 s timeout | `KnownUser.V3.Java/Documentation/IntegrationConfigProvider.java:15-86`; `KnownUser.V3.ASPNET/Documentation/IntegrationConfigProvider.cs:20-100` |
| Legacy public pull | `https://{cid}.queue-it.net/status/integrationconfig/{cid}?qr={time-based}` | none (cache-buster) | 5-10 min recommended | `KnownUser.V3.PHP/Documentation/README.md:9-10` |
| CloudFront | same `/secure/` endpoint via `https.get` | `api-key` | in-memory global cache 5 min, **1 s timeout**, serves stale on timeout | `KnownUser.V3.CloudFront/ViewerRequest/integrationConfigProvider.js:1-56` |
| Fastly | same endpoint via a backend named `queue-it` (host override `{cid}.queue-it.net`) | `api-key` | Fastly CacheOverride `ttl=300`, `swr=300`; non-200 gives `""` | `KnownUser.V3.Fastly/src/integrationConfigProvider.ts:3-41,89-112` |
| Akamai `cache` | `GET /queueit/integrationconfig/` on the same property; an Akamai rule forwards it to Queue-it's origin and caches it ("prefresh") | `api-key` | Akamai edge cache; 1400 ms timeout | `KnownUser.V3.Akamai/integrationConfigProvider.ts:23-29`; README lines 96-118 |
| Akamai `inline` | config pasted into the bundle | — | redeploy | `integrationConfigProvider.ts:1-3,13-14` |
| Akamai `edgekv` (**push**) | GO pushes through the Akamai EdgeKV API into namespace `QueueIT`, item `integrationConfig` (the code reads group = customerId; the README says group `integrations`) | EdgeKV access token in `lib/edgekv_tokens.js` (6-month lifetime, generated in GO) | EdgeKV | `integrationConfigProvider.ts:31-40`; README lines 120-187 |
| Cloudflare (**push**) | GO "Publish web endpoint" = `https://{worker}/?__push_queueit_config`. It POSTs JSON `{"hash": HMAC-SHA256(secret, integrationInfoHex), "integrationInfo": "<hex-encoded config JSON>"}`. The worker verifies it, hex-decodes, and does `KV.put("info", json)` | HMAC with the customer secret | Workers KV (eventually consistent) | `KnownUser.V3.Cloudflare/requestResponseHandler.ts:25-28`; `integrationConfigProvider.ts:4-40`; README lines 27-40 |

Consequences:
- **[CONFIRMED]** The config is a **versioned document** (`Version` sent as `cver` on every redirect, so the queue server knows which config version the connector used).
- **[INFERRED]** GO keeps a published-config store per customer and serves it from the queue front end (`/status/...`). Publishing is an explicit "Publish Now" action (Cloudflare README line 40), which implies draft vs published states and a monotonically increasing version.
- **[INFERRED]** Push to edges is done by a GO "publisher" worker that signs the payload with the customer secret, or calls the CDN's KV API with customer-supplied credentials.

---

## 6. AJAX / SPA / mobile handling [CONFIRMED]
- The client sends header `x-queueit-ajaxpageurl: <URL-encoded current page URL>`. This marks the request as "queue-aware AJAX" (`KnownUser.ts:12,24-35`). The SDK then uses that page URL as the return target `t` (so the user returns to the page, not to the XHR endpoint) and sets `isAjaxResult=true`.
- Instead of a 302 (which XHR/fetch would follow silently), the server returns **200** with `x-queueit-redirect: <URL-encoded queue URL>` and `Access-Control-Expose-Headers: x-queueit-redirect` (`Models.ts:61-70`; README lines 72-77; Cloudflare `requestResponseHandler.ts:54-63`; Akamai `main.ts:60-65` responds with a `200` and an empty body).
- The client-side script performs the navigation. Pages include `//static.queue-it.net/script/queueclient.min.js` and `queueconfigloader.min.js` with `data-queueit-intercept="true"`, `data-queueit-intercept-domain`, `data-queueit-c` (`KnownUser.V3.Fastly/README.md:122-136`). **[INFERRED]** queueclient.min.js monkey-patches XHR/fetch to add the header and to follow `x-queueit-redirect`.
- Akamai can also take the AJAX URL from the `PMUSER_QUEUEIT_AJAXURL` variable (`akamaiContextProvider.ts:62-67`).
- **Mobile/API:** the token can be sent as the request header `x-queueittoken` (Section 1.7). The Akamai and Fastly connectors skip the "strip token" 302 for AJAX results ("Support mobile scenario", `KnownUser.V3.Akamai/main.ts:76-78`; `KnownUser.V3.Fastly/src/requestResponseHandler.ts:93-99`).

---

## 7. Debug / connector diagnostics [CONFIRMED]
- Trigger: a valid `queueittoken` with `rt_debug`. **[INFERRED]** Queue-it support or GO generates this, since it must be signed with the customer secret and unexpired.
- `ConnectorDiagnostics.verify` (`KnownUser.V3.Javascript/src/QueueITHelpers.ts:176-225`; Java `QueueITHelpers.java:59-141`; Python `connector_diagnostics.py:6-53`):
  - customerId or secret missing: `ConnectorDiagnosticsRedirect` to `https://api2.queue-it.net/diagnostics/connector/error/?code=setup`
  - hash mismatch: `https://{cid}.api2.queue-it.net/{cid}/diagnostics/connector/error/?code=hash`
  - expired: `...?code=timestamp`
  - otherwise `isEnabled=true`
- When enabled, debug entries are written to the cookie **`queueitdebug`**. The value is `key=value|key=value...`, it expires in **20 min**, and it is not HttpOnly or Secure (`KnownUser.ts:49-71`; ASP.NET `KnownUser.cs:290`). Entries: `SdkVersion`, `Runtime` (Java), `ConfigVersion`, `PureUrl`/`TargetUrl`, `QueueitToken`, `OriginalUrl`, `QueueConfig`/`CancelConfig` (`getString()` dumps, `Models.ts:18-23,36-41`), `MatchedConfig`, `ServerUtcTime`, `RequestIP`, `RequestHttpHeader_Via/Forwarded/XForwardedFor/XForwardedHost/XForwardedProto`, `Exception`.
- Edge-specific: the Akamai `PMUSER_QUEUEIT_ADD_DEBUG` setting puts exception JSON into the `x-queueit-failed` header (`main.ts:92-94,170-193`). The Fastly connector logs `IgnFetch:{x-cache}:{x-cache-hits}` (`integrationConfigProvider.ts:29-35`).
- **[INFERRED]** The `api2.queue-it.net` "diagnostics" service is a Queue-it endpoint that shows the setup problem to support staff. It is also tenant-routed by subdomain.

---

## 8. Edge connector specifics

### 8.1 Cloudflare Worker (`KnownUser.V3.Cloudflare`)
- Flow: `app.ts` `handleRequest`: `onClientRequest`. A Response there means short-circuit; otherwise `fetch(request)` to the origin, then `onClientResponse` (`app.ts:11-28`).
- Config: KV binding `IntegrationConfigKV`, key `info`, pushed via `?__push_queueit_config` (Section 5.3).
- Client IP comes from `cf-connecting-ip` (`contextProvider.ts:50-52`).
- Cookies: the Set-Cookie string is built manually: `name=enc(value); expires=..; domain=..; HttpOnly; Secure; path=/`. **Only one output cookie is kept** (`setOutputCookie` overwrites, lines 23-25, 88-107) and appended in `onClientResponse` (`requestResponseHandler.ts:97-109`).
- No-cache headers only when the connector generated the response (`sendNoCacheHeaders`, lines 104-113, 124-129).
- Failure: exception, then `isError=true`, then the request is passed to the origin with `x-queueit-failed: true` (lines 85-94, 106-108). **Fail-open.**
- OPTIONS ignore is a compile-time flag (`SHOULD_IGNORE_OPTIONS_REQUESTS`, line 3).

### 8.2 Akamai EdgeWorker (`KnownUser.V3.Akamai`)
- Settings come from **hidden PMUSER variables** in the property: `PMUSER_QUEUEIT_CUSTOMERID`, `_SECRET_KEY`, `_API_KEY`, `_CONFIG_TYPE` (`inline|cache|edgekv`), `_IGNORE_REQUEST`, `_GENERATE_EQTOKEN`, `_EQTOKEN_VALIDITY`, `_ADD_DEBUG`, `_NO_KEY` (`queueitHelpers.ts:27-66`). Client IP comes from `PMUSER_TRUE_CLIENT_IP` = `{{builtin.AK_CLIENT_REAL_IP}}` (README lines 46-49; `akamaiContextProvider.ts:72-74`).
- `onClientRequest` cannot set response headers on pass-through. The Set-Cookie string is stashed in `PMUSER_QUEUEIT_C` when it is shorter than 800 chars. Otherwise the sentinel `TOO_BIG_COOKIE` is stored, and `onClientResponse` **re-runs the whole validation** to regenerate the cookie (`main.ts:32-40,109-120`). This shows an edge-platform constraint: request→response state is passed through size-limited variables.
- Markers: `PMUSER_QUEUEIT_EXECUTED=true` (line 25), `PMUSER_QUEUEIT_REDIRECTED=true` (lines 73,82), `PMUSER_QUEUEIT_ER` (error), all usable in property rules for fallback logic (README line 62).
- **Failover:** README Steps 8/36-44 recommend a "Site Failover" behaviour because EdgeWorkers "may fail to execute the first time", so the request is retried without the worker. That is fail-open at the CDN level.
- Quirk: `validateRequest` passes `requestUrl` (**with** the token) rather than `requestUrlWithoutToken` into `validateRequestByIntegrationConfig` (`main.ts:153-168`). Trigger matching and the error-page target therefore include the token.

### 8.3 Fastly Compute (`KnownUser.V3.Fastly`)
- Settings come from the Config Store `IntegrationConfiguration` with keys `customerId`, `apiKey`, `secret`, `queueItOrigin`, `workerHost` (`src/integrationConfigProvider.ts:43-74`; `fastly.toml`).
- `workerHost` rewrites the request URL host before matching and targeting (for a worker behind another hostname) (`integrationConfigProvider.ts:129-142`).
- Client IP comes from `Fastly-Client-IP` (`src/contextProvider.ts:101-103`).
- This port's cookie writer emits **no HttpOnly or Secure flags** (`setCookie(name, value, domain, expiration)` only, `contextProvider.ts:113-120`).
- The SDK is a fork (3.6.2) that returns `Pair<result, error>` instead of throwing (`src/sdk/Models.ts:1-10`; `KnownUser.ts:273,344-361`). On error, `isError` is set and `x-queueit-failed` is added (`requestResponseHandler.ts:111-123`). **Fail-open.**
- If integration details are missing, it returns `404 "No integration details found."` (lines 22-27). That is **fail-closed** for misconfiguration, unlike the other connectors.

### 8.4 AWS CloudFront Lambda@Edge (`KnownUser.V3.CloudFront`)
- Two functions:
  - ViewerRequest does the validation. Its context provider stores Set-Cookie strings in a synthetic *request* header `queueit-response-set-cookie` (`cloudFrontHttpContextProvider.js:86`).
  - ViewerResponse copies them to the response and maps `queueit-response-error` to `x-queueit-failed` (`ViewerResponse/index.js:1-27`).
- Secrets (`CustomerId`, `SecretKey`, `APIKey`) are hard-coded in `index.js` or set with `setIntegrationDetails` (`ViewerRequest/index.js:7-22`). There is no secrets manager.
- Client IP comes from `request.clientIp` (`cloudFrontHttpContextProvider.js:38`).
- Config download failure is logged and leaves `integrationConfig=""`. The `JSON.parse` then throws, and the outer handler returns the original `request`, so **fail-open** (`ViewerRequest/index.js:24-34,53-63`).

### 8.5 Cross-cutting edge observations
- Every edge connector runs the **same core SDK** (`queueit-knownuser`) and only adapts I/O, crypto, config retrieval and cookie plumbing.
- Every edge connector adds `kupver` to queue redirects, which reports connector platform and version telemetry to Queue-it.
- None caches the protected origin response specially. They only mark redirect responses no-cache. Static assets are excluded by routing (Cloudflare "NONE" routes, README line 33-39; Akamai rule criteria) to save invocations.

---

## 9. Endpoints the connectors call or reference [CONFIRMED]

| Endpoint | Caller | Purpose |
|---|---|---|
| `GET https://{cid}.queue-it.net/status/integrationconfig/secure/{cid}` (header `api-key`) | Java/.NET samples, CloudFront, Fastly, Akamai (via property) | Fetch the published integration config |
| `GET https://{cid}.queue-it.net/status/integrationconfig/{cid}?qr=...` | PHP docs | Legacy fetch |
| `POST https://{worker}/?__push_queueit_config` | **Queue-it GO → customer** | Config push (Cloudflare) |
| Akamai EdgeKV API (customer's Akamai host) | **Queue-it GO → Akamai** | Config push (EdgeKV) |
| `https://{queueDomain}/?c=...` | browser (302) | Enqueue |
| `https://{queueDomain}/error/{code}/?...` | browser (302) | Token or cookie error page |
| `https://{queueDomain}/cancel/{cid}/{eid}/{qid}?...&r=` | browser (302) | Cancel session |
| `https://{cid}.api2.queue-it.net/{cid}/diagnostics/connector/error/?code=` and `https://api2.queue-it.net/diagnostics/connector/error/?code=setup` | browser (302) | Connector diagnostics |
| `//static.queue-it.net/script/queueclient.min.js`, `queueconfigloader.min.js` | browser | Client-side SPA/AJAX integration |

There are **no runtime "report usage" or heartbeat calls** from any connector. Telemetry reaches Queue-it only through the redirect query parameters (`ver`, `kupver`, `cver`, `man`, `icr`).

---

## 10. Error handling summary [CONFIRMED]

| Situation | Behaviour |
|---|---|
| Token hash mismatch, wrong eventId, expired `ts`, IP mismatch | 302 to `{qd}/error/{hash|eventid|timestamp|ip}/` with the original token, current `ts`, `t`, and `icr` for IP. Any existing invalid cookie is deleted. |
| Cookie expired or tampered, no token | Cookie deleted and a normal enqueue redirect (the user re-queues; the queue server can recognise them via queueId? **[INFERRED]**: probably not, since queueId is only in the deleted cookie and isn't sent). |
| Cookie bound to another IP, no token | 302 `{qd}/error/connector/sessionstate/` with `icr` |
| Config missing or invalid JSON, missing params | `KnownUserException` thrown. The host catches it, sets `x-queueit-failed: true` and **passes the request through** (fail-open) |
| Queue-it config endpoint down | Cached config used (CloudFront stale-on-timeout; Fastly SWR; Java keeps the last good config). With no config at all, fail-open. |
| Queue-it queue front end down | **Not handled by the connector.** Users are redirected to an unavailable queue host. **[INFERRED]** Queue-it relies on the HA of `*.queue-it.net` (multi-region, CDN-fronted). |

---

## 11. Full sequence (happy path)

```
Browser            Connector (edge/server)                    Queue-it queue front-end ({cid}.queue-it.net)       GO platform
  |  GET /product (no cookie, no token)                                   |                                          |
  |------------------->| match trigger (Integrations[] first-match)       |                                          |
  |                    | cookie NotFound, no token                        |                                          |
  |<-- 302 https://{qd}/?c=cid&e=eid&ver=..&cver=12&man=..&t=<url>&kupver=..                                       |
  |  GET {qd}/?c=..&e=..&t=..  --------------------------------------------->| assign queueId, waiting room UI (layout l, culture cid)
  |  (polls/waits in queue; possibly enqueuetoken/invite checks)            |                                          |
  |<-------------------------------------- 302 <t>?queueittoken=e_eid~q_<qid>~ts_<exp>~ce_..~cv_..~rt_queue[~hip_..]~h_<hmac>
  |  GET /product?queueittoken=...                                          |                                          |
  |------------------->| verify HMAC(secret), e==eid, ts>=now, hip         |                                          |
  |                    | Set-Cookie QueueITAccepted-SDFrts345E-V3_eid=EventId=..&QueueId=..&RedirectType=queue&IssueTime=..&Hash=..
  |<-- 302 /product (token stripped) + Set-Cookie + no-cache                |                                          |
  |  GET /product (cookie)                                                  |                                          |
  |------------------->| cookie valid (IssueTime+validity>now) → pass; if sliding: re-issue cookie                       |
  |<-- 200 origin content                                                   |                                          |
  ...
  |  GET /logout  (Cancel action)                                           |                                          |
  |------------------->| cookie valid → delete cookie                       |                                          |
  |<-- 302 {qd}/cancel/cid/eid/qid?...&r=<url> ----------------------------->| mark session ended → 302 r              |
Background: connector ⇐ GET /status/integrationconfig/secure/{cid} (api-key) every ~5 min, or GO ⇒ push to edge KV on "Publish"
```

---

## 12. Architectural conclusions for our design

Each conclusion is marked confirmed or inferred.

1. **Stateless edge admission check [CONFIRMED].** Protected-site traffic never reaches Queue-it after admission. All state sits in signed client tokens and cookies. Our "connector" should be a small, pure library (request → decision) with pluggable crypto and I/O, and thin adapters per platform (Node/Fastify middleware, CDN workers).
2. **Separate control and data planes [CONFIRMED].** The config is authored and published in GO, then distributed (pull with 5-minute cache plus SWR, or push to edge KV), and versioned (`cver`). The queue engine (the waiting-room UI and admission) is a separate, tenant-routed service on `{cid}.queue-it.net`. The connector never talks to the queue engine directly; the browser carries the protocol through redirects.
3. **Per-tenant symmetric secret [CONFIRMED].** One secret covers HMAC for tokens, cookies, IP hashes, config push and enqueue tokens. Simple, but it means (a) the queue engine must hold every tenant's secret, (b) rotation is hard (no key ID in tokens or cookies), and (c) comparisons aren't constant-time. **Our improvement:** add a key ID (`kid`) field, support dual-key rotation, use constant-time compare, and consider asymmetric signing (Ed25519) so connectors only hold a public key.
4. **Token design [CONFIRMED].** `~`/`_` key-value pairs with an HMAC over everything except `h` give forward-compatible extensibility (unknown fields like `ri` and `c` are tolerated). Expiry is an absolute `ts`. There is no nonce or one-time use, so replay is mitigated only by a short TTL, the token-stripping redirect and optional IP binding.
5. **Session model [CONFIRMED].** Per-waiting-room cookie. Sliding validity is controlled by the connector config, or fixed validity is imposed by the token's `cv`. The browser cookie lives 24 h, but the logical expiry is enforced via HMAC-protected IssueTime.
6. **Fail-open by default [CONFIRMED]**, plus the `x-queueit-failed` and `x-queueit-connector` observability headers. The redirect query parameters (`ver`, `kupver`, `cver`, `man`, `icr`) give Queue-it fleet-wide connector telemetry for free, logged at the queue front end.
7. **Things the connectors don't show** (must come from other sources): the queue ordering algorithm, rate (outflow) control, queueId issuance and storage, how `ts` and `cv` are chosen, idle/safety-net/pre-queue modes (only hinted at by the `rt` values `idle`, `disabled`, `DirectLink`), bot protection, and the Admin API.

### Bugs and quirks worth noting (lessons for our implementation)
- Enum truthiness bug in `reissueQueueCookie` (`KnownUser.V3.Javascript/src/UserInQueueStateCookieRepository.ts:256`).
- Case asymmetry in the cookie hash for eventId (JS lines 135 vs 196).
- `setErrorDetails()` is called without its target (line 334).
- Akamai validates against the URL *with* the token (`KnownUser.V3.Akamai/main.ts:165`).
- Cloudflare and Akamai keep only a single Set-Cookie (`contextProvider.ts:23-25`).
- The Fastly cookie lacks Secure/HttpOnly. No connector sets SameSite.
- Non-constant-time hash comparisons everywhere.
- Malformed enqueue-token custom data in Akamai (`akamaiEnqueueTokenProvider.ts:26`).
- Feature drift between ports: IP binding, `icr` and enqueue tokens exist only in JS ≥3.7.x and its bundles; Java, .NET, Python and PHP (3.7.0) and Fastly (3.6.2) lack them. This argues for **one core implementation compiled or shared across adapters**, with a conformance test suite.
