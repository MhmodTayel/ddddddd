# Queue-it — Documented Behavior, Configuration, APIs, Security & Integration (Research Report)

Scope: public documentation, help center, blogs, official open-source SDK READMEs/packages, and a small number of third-party sources. Research only, no implementation.
Date of research: 2026-12-20.

## 0. Method, confidence levels, and limits

- **Network limits.** queue-it.com, queue-it.net (including `api2.queue-it.net` and `helpcenter.queue-it.net`), carahsoft.com, xipher.dk and the UK Digital Marketplace could **not** be fetched directly (DNS blocked in this environment). Their content was taken from search-engine summaries, so the exact wording on those pages is unverified.
- **Primary evidence I could read directly:**
  - Official Queue-it GitHub repos: `queueit/android-webui-sdk` (source + `documentation/protected_apis.md`), `queueit/ios-webui-sdk` README, `queueit/react-native-queue-it` README, `queueit/QueueToken.V1.JAVA` README, and `queueit/api-documentation` (Java sample against API v2).
  - Official npm packages: `@queue-it/queue-token` 1.0.5 README; `@queue-it/fastly` 5.5.0 source; `@queue-it/connector-javascript` 5.1.0 dist.
  - Third-party code that calls Queue-it APIs: `gfish/queue_it` (Ruby, legacy 2014-era) and `dapperlabs-platform/queue-it-prometheus-exporter` (Go).
- **Out of scope here:** deep analysis of the KnownUser v3/v4 connector code (another agent covers it) and the infrastructure talks/HA white paper (a third agent covers them). I only touch these where they explain documented behavior.
- **Legend:**
  - **[OFFICIAL]**: Queue-it documentation, blog, help center, or official SDK.
  - **[OFFICIAL-CODE]**: read directly in Queue-it's published SDK or package code.
  - **[3P]**: third-party source.
  - **[INFERRED]**: my own reasoning from the evidence.
  - **[UNCERTAIN]**: conflicting or thin evidence.

---

## 1. How it works: the visitor flow

### 1.1 Core redirect model
- **[OFFICIAL]** A connector (client-side JS, server-side SDK, or CDN edge worker) checks each request against **Integration Rules**: is the URL protected, and does the visitor already hold a valid Queue-it token or session cookie? If the path is protected and neither exists, the connector returns **HTTP 302** to the Queue-it waiting room on `{customerId}.queue-it.net` or a customer CNAME. When it is the visitor's turn, Queue-it sends them back with another **302** to the target URL, appending a signed **`queueittoken`** query parameter. The connector validates the token and sets a session cookie, so later page views pass without a redirect. (queue-it.com/developers/how-queue-it-works; AWS APN blog)
- **[OFFICIAL]** In a **non-queue situation** (safety net, idle and similar states), Connector ≤ v4 still makes the visitor round-trip: a 302 to Queue-it, then an immediate 302 back with a signed token, and no waiting room is shown. The visitor doesn't notice, but every protected first request depends on Queue-it being reachable. (whats-new-august-2025)
- **[OFFICIAL] Connector v5 "Direct Pass"** (announced Aug 2025): the connector asks Queue-it server-to-server whether a queue situation exists. Only visitors who must actually queue get a 302. If Queue-it is unreachable, the visitor continues to the site with a **"time-out cookie"** while the connector keeps retrying. (whats-new-august-2025; Akamai connector v5 page)
  - **[OFFICIAL-CODE]** The `@queue-it/fastly` 5.5.0 and `@queue-it/connector-javascript` 5.1.0 packages show the mechanics:
    - Direct Pass is `POST https://{customerId}.queue-it.net/front-door/api/{customerId}/waiting-rooms/{waitingRoomId}/try-pass`.
    - Headers: `x-queueit-proxykey: <proxy key>` and `x-queueit-clientip-yb85x: <client IP>`, plus the User-Agent and Referer.
    - Request body: `{protectedUrl, connectorPlatformVersion, sdkVersion, actionName}`.
    - Response: `{HasPassed, QueueItToken}`. A 4xx means not passed. A 5xx or timeout throws.
    - Timeout defaults to **3000 ms**, clamped to **800–5000 ms**.
    - **On timeout or error the connector fails open.** It stores a session cookie with `redirectType="timeout"` and a fixed **3-minute** validity, then lets the request through. The returned token is validated locally before the state cookie is persisted.
    - The proxy key comes from GO → Account → Settings → Integration. v5 refuses to run without the proxy key unless `QIT_DIRECTACTIONS_DISABLE=true`.
    - **[INFERRED]** Direct Pass therefore needs a low-latency "front door" decision API that answers "queue or pass" per request and issues a signed token synchronously.
- **[OFFICIAL]** **Double Queue Exemption** (Jan 2025; more connectors Nov 2025 and Mar 2026): a visitor who has passed waiting room A is exempt from waiting room B in the same journey. It is configured with Queue and Cancel Actions in Integration Rules. (whats-new-in-connectors; whats-new-november-2025)

### 1.2 Waiting room lifecycle and phases
- **[OFFICIAL]** The phases are **Idle → Pre-queue → Queue → Post-queue** (quick start guide v3.0, Feb 2025; developers/how-queue-it-works).
  - In **Idle**, the room has not started yet.
  - In **Pre-queue**, visitors see a countdown and *do not get a queue number*.
  - Idle and Pre-queue can be skipped if the room starts immediately.
- **[OFFICIAL]** Operator controls are Play (resume a paused or disabled room), **Pause**, and **End** (ends permanently). While a room is **paused**, nobody is redirected to the site and everyone stays in the waiting room. (helpcenter: "What does it mean when a waiting room is paused?")
- **[OFFICIAL] "Ended" page**: shown after the room's end time, typically because the sale sold out or the published end time passed. (helpcenter 600385)
- **[OFFICIAL-CODE] Redirect types in the token / SDK enum** (`android-webui-sdk/RedirectType.java`): `queue, safetynet, afterevent, disabled, directLink, idle, debug, bypass, unknown`. The type is encoded inside the queueittoken as `~rt_<type>~` (`QueueITWaitingRoomProvider` regex `\~rt_(.*?)\~`). Connector v5 adds `timeout` for fail-open sessions.
- **[OFFICIAL-CODE] Event config fields (API v2 Java sample):**
  - `AfterEventLogic`: `RedirectUsersToTargetPage` or `RedirectUsersToSpecialPage`, with `AfterEventRedirectPage`.
  - `IdleQueueLogic`: `UseBeforePage` or `RedirectUsersToSpecialPage`, with `IdleQueueRedirectPage`.
  - **[INFERRED]** So "redirect when queue is over" and "idle behavior" are per-event policies: pass visitors straight through, show a page, or redirect to a URL.

### 1.3 Visibility and activation modes
- **[OFFICIAL] "Always Visible"**: every visitor goes through the waiting room regardless of volume. Recommended for testing. (quick start guide)
- **[OFFICIAL] "Visible at Peak" / Safety Net / 24/7 Peak Protection**: the room is dormant until **inflow (visitors/min) exceeds a configured threshold**. It then queues FIFO and switches itself off again when the queue empties. (online-traffic-management; product/24-7-protection; how-does-queue-it-work)
  - **[OFFICIAL-CODE]** The API v2 field is `SafetyNetMode`, with values such as `Disabled` (legacy Ruby client) and `OutputThroughput` (2018 Java sample). Visible-at-Peak is likely an output-throughput safety net.
  - **[INFERRED]** The trigger appears to compare arrival rate with the configured max outflow, not a separate threshold. **[UNCERTAIN]**
- **[OFFICIAL]** Low-intelligence scraper bots can trigger peak mode early. The 24/7 Bot Protection add-on addresses this. (blog/bot-protection-24-7)
- **[OFFICIAL] Scheduled waiting room**: pre-queue with a countdown. At start time the pre-queue is **randomized "like a raffle"**. Later arrivals get FIFO positions behind the randomized cohort. (blog/first-in-first-out-randomization; product/scheduled; pre-queue page)
  - Rationale: this removes the "arrive early / arrive at T-0 fastest" advantage that bots exploit.
  - Safety-net activation is plain FIFO.
- **[OFFICIAL] Invite-only waiting room**: a separate room type. It requires the "Invite-only" feature and the "Server-side / CDN Workers Connectors" feature. (blog/invite-only-waiting-room) See §4.

### 1.4 Queue identity, position, and the queue page
- **[OFFICIAL] Queue ID**: a unique per-visitor identifier (GUID).
  - Visitors can transfer their place to another device: click the Queue ID link at the bottom of the queue page, then "Copy my link". The operator can disable this. (helpcenter 568032)
  - Support asks visitors for their Queue ID to diagnose issues.
- **[OFFICIAL] Queue number and Queue ID validity**:
  - `QueueNumberValidityInMinutes` is how long a visitor has to reach the site after their turn. Missing the window means rejoining. A help-center FAQ cites 10 minutes as a typical window. [UNCERTAIN: varies per event]
  - **[OFFICIAL] `MaxNoOfRedirectsPrQueueId`** ("Max redirects per user / per Queue ID") is how many times the same Queue ID can be redirected to the target. Defaults seen: 1 in the Ruby client, 3 in the Java sample.
  - The Diagnostics tab counts **Expired Queue IDs** and **Exceeded Redirects**. A high Exceeded count suggests an integration redirect loop. A high Expired count suggests a mismatch between the target site's session timeout and Queue ID validity. (blog/diagnostics-tab)
- **[OFFICIAL] Queue page information** (default "refined" theme): progress percentage, **estimated arrival time**, **estimated wait time**, **users ahead of you**, and "last updated".
  - The operator chooses which items to show, and can cap "users ahead" (e.g. "2,000+").
  - The progress bar is customizable.
  - The ETA is an estimate computed on Queue-it's side from the current outflow. It changes mainly when outflow changes or the room is paused. The visitor's place in line does not change. (blog/custom-waiting-room-experience; helpcenter 600370)
- **[OFFICIAL]**
  - Refreshing, closing the browser, or a phone sleeping does not lose the place, as long as the visitor returns before their turn.
  - When the turn comes, the visitor is redirected automatically. Inactive devices see a click-to-continue popup.
  - Cookies must be enabled. Without them the visitor re-queues repeatedly because the post-queue session cookie can't be set. (helpcenter 600376, 600374, 600362, 600387)
- **[OFFICIAL] Email notification**: visitors can enter an email to be notified "it's your turn".
  - **[OFFICIAL-CODE]** The Statistics API exposes `notificationfirst` and `notificationyourturn` counts, plus `TotalEmailCount` and `TotalEmailNotificationCount`. SMS is not available (G2 user report, [3P]).
- **[OFFICIAL-CODE]** Mobile SDK notes:
  - Queue-it remembers the visitor's place per device across app restarts.
  - Starting a new run immediately after passing can show **"Rejected queue number"**. **[INFERRED]** This implies server-side de-duplication by a device/user ID: the SDK sends Android `ANDROID_ID` as `userId`.
- **[3P]** The queue page polls a status endpoint, observed as `/spa-api/queue/{c}/{e}/{queueId}/status`, to refresh position and ETA. When the turn arrives, the response carries the redirect URL. Older client code used `redirectUrl` / `isRedirectToTarget`. [UNCERTAIN; undocumented, may change]
- **[OFFICIAL-CODE]** The legacy KnownUser v2 return URL (Ruby gem, ~2014) carried `q` (Queue ID), `p` (obfuscated queue number), `ts`, `c`, `e`, `rt=Queue`, and `h` = MD5(url + secret). Legacy cancel URL: `https://{c}.queue-it.net/cancel.aspx?c=&e=&q=`. This shows how the token design evolved to KnownUser v3 (HMAC-SHA256).

### 1.5 Outflow (admission rate) model
- **[OFFICIAL]** Queue-it is **rate-based**: "max outflow" is in **visitors per minute** (API v2 legacy field `MaxRedirectsPerMinute`; statistics metric `maxoutflow`, "highest amount of Queue IDs allowed to be redirected per minute").
  - Outflow can be changed live in GO or through the API.
  - Queue-it recommends sizing it from load tests and ramping up gradually during onsales. (lp/virtual-waiting-room; blog/rate-based-queuing)
- **[OFFICIAL]** Queue-it's argument for rate over concurrency: bottlenecks such as checkout are throughput-bound, and one-in-one-out (concurrent-user) queues can't produce accurate wait times. Their simulation shows rate-based admission giving a steadier active-user count (883 vs 560) and more checkouts. (blog/rate-based-queuing)
- **[OFFICIAL]** No documented **automatic, performance-driven outflow** was found. Outflow is changed manually or by API, and the waiting room *activation* is automatic (Visible at Peak). (G2 reviews: operators drop outflow to the minimum during backend trouble.) **[UNCERTAIN]**: a feature called "dynamic outflow" may exist behind login.
- **[OFFICIAL-CODE]** Statistics metrics that reveal internal accounting:
  - `queueoutflow` vs `queueuniqueoutflow` (first redirect of a Queue ID). Re-redirects are counted separately.
  - `oldqueuenumbers` / `TotalOldQueueNumbers`: Queue IDs that reached the front and did *not* take their turn. **[INFERRED]** These are probably the "unused queue numbers" shown in the dashboard. They consume outflow slots, which is why visible outflow can be below max.
  - `redirectedpercentage`: percent who took their turn within a minute.
  - `returningqueueitemsinlessthan30s`: Queue IDs returning to the queue less than 30 s after redirect ("fast re-entering"), a loop or abuse signal.
  - `queueexpectedwaittime` and `queueactualwaittime`.
  - **[INFERRED]** The admission scheduler releases a queue-number window per minute. Visitors whose number is ≤ the released cursor get redirected when their page next polls. Unclaimed numbers become "old queue numbers". This matches FIFO cursor/counter designs but is not explicitly documented.

---

## 2. Waiting room configuration (documented fields)

### 2.1 Event / waiting room object (API v2, from the official Java sample and the legacy Ruby client) [OFFICIAL-CODE]

| Field | Meaning / observed values |
|---|---|
| `EventId` (path) | Waiting room ID (customer-chosen slug). Alias via `DomainAlias`. |
| `DisplayName`, `Description` | Labels |
| `RedirectUrl` | Default target URL |
| `TimeZone`, `TimeZonePostfix` | Windows time-zone names ("GMT Standard Time", "UTC") |
| `PreQueueStartTime`, `EventStartTime`, `EventEndTime` | ISO-8601 UTC. Scheduling. The search API returns `PreQueueStartsMinuesBefore`. |
| `EventCulture`, `BrowserCultureEnabled` | Default language; use browser language |
| `MaxNoOfRedirectsPrQueueId` | Max redirects per Queue ID |
| `QueueNumberValidityInMinutes` | Time to use the turn |
| `AfterEventLogic` / `AfterEventRedirectPage` / `AfterEventEndUserRedirectsEnabled` | Post-queue behavior |
| `IdleQueueLogic` / `IdleQueueRedirectPage` | Idle behavior |
| `SafetyNetMode` | `Disabled`, `OutputThroughput` (safety net) |
| `KnowUserSecurity` / `KnowUserSecretKey` | `MD5Hash` (legacy v2) or `KnownUserV3`. Per-event secret. |
| `TargetUrlSupportEnabled`, `TargetUrlValidationRegex` | Allow dynamic target URL (`t=` param), validated by regex to stop open redirects |
| `JavaScriptSupportEnabled` | Client-side JS integration allowed |
| `CustomLayout`, `AllowedCustomLayouts` | Theme |
| `XUsersInFrontOfYou` | "Users ahead" display cap |
| `CaptchaType` | Bot challenge type |
| `RequireKey` | **[INFERRED]** Require enqueue key/token (invite-only or unique key) |
| `IsTest` | Test waiting room flag |
| `UseSSL` | `Auto` |
| `QueueStatus` / `QueueStatusText` | e.g. "Running". Search filter `Phase in (prequeue, queue)`. |

The legacy API also had `PUT /2_0_beta/event/{id}/queue/speed` with body `{"MaxRedirectsPerMinute": "15"}` to set outflow.

### 2.2 Session and cookie settings (connector side)
- **[OFFICIAL]** The connector-side session cookie is `QueueITAccepted-SDFrts345E-V3_{eventId}` on the connector (customer) domain. It verifies that the user has a valid session for that waiting room. Lifetime is set per integration action (`cookieValidityMinute`). It can be **extended on activity** (`extendCookieValidity`; `isStateExtendable` is false for fixed-validity states such as safety-net/timeout). It also carries cookie domain, HttpOnly, and Secure flags. (cookie statement; KnownUser Ruby/JS code [OFFICIAL-CODE])
- **[OFFICIAL-CODE]** The connector state cookie can be **IP-bound**: the state stores `hashedIp`, and `state.isBoundToAnotherIp` sends the visitor to the error page. This is Queue-it's "IP Binding" feature: the same visitor must enter and exit the queue.
- **[OFFICIAL] Queue-it-domain cookies** (on `.queue-it.net` or the CNAME), from the cookie statement updated 2026-02-06:
  - `Queue-it-token`: lets QueueFront detect that the visitor already got a connector token if the URL parameter is lost, e.g. after the target redirects to login. Lifetime about 3 minutes per a third-party listing.
  - Backup cookies of the queue/visitor IDs.
  - `queueitsoftblock_{queueId}`: soft block.
  - `Queue-it-visitorsession`: added in March 2026, browser-session lifetime, essential. It links multiple Queue IDs to one visitor and observes non-queue (SafetyNet) traffic.
  - Note: "QueueFront" is Queue-it's own name for the waiting room front-end servers.

### 2.3 Integration configuration (triggers and actions)
- **[OFFICIAL]** **Integration Rules** run inside the connector. **Triggers** match on URL, request body, user agent, cookie, HTTP header, and JavaScript variable, with ANY/ALL logic. **Actions**:
  - Queue action: send to waiting room X, with cookie domain/validity, layout, culture and similar settings.
  - **Cancel action**: invalidate the session after checkout ("one purchase per journey"). It also cancels the Queue ID server-side; the statistic `queueidscanceled` counts "Canceled by Cancel Action or API".
  - **Ignore action**: static assets, good bots, AJAX.
  (orchestration-rules; integration-api blog)
- **[OFFICIAL-CODE]** Connectors download the published integration config, as JSON, from `https://{customerId}.queue-it.net/status/integrationconfig/secure/{customerId}` with an `api-key` header. The Fastly connector caches it for **60 s TTL plus 60 s stale-while-revalidate**. **[INFERRED]** This is a pull-based control-plane → data-plane config distribution with versioning.
- **[OFFICIAL]** **"Verify Action"** (QueueIdUsageLimit, v5 connectors) stops a holder from sharing their cookie with others:
  - **[OFFICIAL-CODE]** The connector calls `POST https://{c}.queue-it.net/api/queue/verifyqidusage/{c}/{waitingRoomId}/{queueId}/{queueIdUsageLimit}` with the `api-key` header.
  - The server **registers the use before deciding**, and returns 403 when the limit is exceeded, with `QIdUsageCount` in the body.
  - It **fails closed**: any error ejects the user.
- **[OFFICIAL]** **Traffic Access Rules** run on Queue-it's infrastructure, not in the connector.

### 2.4 Theming and languages
- **[OFFICIAL]**
  - Custom themes: CSS, HTML (iframes), and JS, uploaded as a ZIP, with an AI theme generator added in 2026.
  - Pages: **Pre-queue, Queue, Post-queue, Error**.
  - **50+ languages**, with a language selector.
  - Static assets come from `assets.queue-it.net` / `static.queue-it.net`, e.g. `assets.queue-it.net/{customer}/userdata/v1/bottom5.html?c=&e=&q=&cid=en-GB` [3P observation].
  (developers/custom-waiting-room-themes; /languages)

### 2.5 Domains
- **[OFFICIAL]**
  - Default waiting room domain: `{customerId}.queue-it.net`. Each customer has at least one dedicated subdomain.
  - Customer CNAME is supported.
  - **"Behind your own CDN/proxy"**: the waiting room is served on the customer's domain under a path prefix (`waitingRoomDomain` and `queuePathPrefix` in the mobile SDKs). Connectors must run in "Behind Proxy" mode.
  - Test environment: `{customerId}.test.queue-it.net`, `{customerId}.api2.test.queue-it.net`.
  (android-webui-sdk README; Java sample; security FAQ)

---

## 3. APIs

### 3.1 API families [OFFICIAL] (queue-it.com/developers/rest-api)

| API | Purpose (documented) |
|---|---|
| **Management API** | Full waiting-room lifecycle: create, manage, monitor, sunset. Bulk operations on up to 100 waiting-room IDs (enable/disable/pause/end) added around Nov 2025. |
| **Integration API** | GET recent or specific published integration-config versions. POST to create and publish a new setup version, or to publish the latest setup to a web endpoint. Used to change triggers and target waiting rooms programmatically. |
| **Statistics API** | Individual statistics (inflow, users waiting, cancelled Queue IDs…) and a summary. Shareable read-only analytics. |
| **Visitor API** | Per queue item: id, entry, redirect, number in line, custom data. Insert/update **custom data** on a Queue ID (e.g. venue, date, session ID). **Cancel** a queue item. |

- Requires the "API" feature on the subscription.

### 3.2 Host, auth, versioning, limits
- **Host:** `https://{customerId}.api2.queue-it.net/2_0/...` (test: `.api2.test.queue-it.net`). [OFFICIAL-CODE Java sample; OFFICIAL SecurityAndData page via search]
- **Auth:** an API key in the **`api-key` HTTP header** (case-insensitive; `Api-Key` in 3P clients). The SecurityAndData page also mentions an api-key query parameter. Keys are managed in GO → Account → API Keys (formerly "/account/security"). [OFFICIAL-CODE]
- **Rate limit:** **10 requests/minute per active event** (SecurityAndData page, via search summary). [OFFICIAL, moderately certain]
- **Error format:** **[3P-CODE]** The Prometheus exporter says Queue-it API errors may come back as a **200 OK body** of `{ErrorCode, ErrorText, HttpStatusCode}`. Numeric values are serialized as **strings** in JSON (e.g. `"TotalQueueCount": "123"`). Timestamps are RFC 3339.
- Documentation is Swagger/help pages at `api2.queue-it.net` (legacy ASP.NET Web API help routes such as `/Help/Api/PUT-2_0_beta-event-eventId`).

### 3.3 Known endpoints (assembled; verify against live Swagger)

| Method & path | Source | Notes |
|---|---|---|
| `GET /2_0/event/{eventId}` | Java sample [OFFICIAL-CODE] | Get waiting room |
| `PUT /2_0/event/{eventId}` | Java sample | Create or update (upsert) waiting room |
| `PUT /2_0_beta/event/{eventId}/queue/speed` | Ruby client [3P, legacy] | `{"MaxRedirectsPerMinute":"n"}` |
| `POST /2_0/event/search` | Exporter [3P] | Filter body `[{"Name":"Phase","Operator":"in","Value":"prequeue, queue"}]` |
| `GET /2_0/event/{id}/queue/statistics/summary` | Exporter [3P] | Fields: `TotalQueueCount, TotalQueueCountBeforeStart, TotalWaitingInQueueCount, TotalLeftQueueCount, NoOfRedirectsLastMinute, NoOfUniqueRedirectsLastMinute, SafetyNetRedirectedCount, RedirectorRedirectedCount, TotalRedirectedCount, TotalEmailCount, TotalEmailNotificationCount, TotalOldQueueNumbers, TotalExceededMaxRedirectCount, ReturningQueueItemsInLessThan30SLastMin, VersionTimestamp` |
| `GET /2_0/event/{id}/queue/statistics/details/{statType}?from=&to=` | Exporter [3P] | Per-minute series: `{From, To, Interval, Entries[{Sum,MinMinute,MaxMinute}], SumOffset}`. Types: `queuebeforeeventinflow, queueinflow, queueuniqueinflow, queueoutflow, queueuniqueoutflow, safetynetoutflow, queueidsinqueue, queueidscanceled, notificationfirst, notificationyourturn, exceededmaxredirectcount, maxoutflow, queueexpectedwaittime, queueactualwaittime, returningqueueitemsinlessthan30s, oldqueuenumbers, redirectedpercentage` |

- **Not confirmed:** the exact paths for enable, disable, pause, end, outflow (current version), Visitor API custom data and cancel, and Integration API publish. **[UNCERTAIN]**

### 3.4 Data-plane APIs (not "public REST", but used by official SDKs)

| Endpoint | Caller | Contract |
|---|---|---|
| `POST https://{c}.queue-it.net/[prefix/]api/mobileapp/queue/{c}/{eventOrAlias}/enqueue?userId=` | Mobile SDKs [OFFICIAL-CODE] | Body `{userId, userAgent, sdkVersion, layoutName?, language?, enqueueToken?, enqueueKey?}`. Response `{QueueId, QueueUrl, QueueUrlTTLInMinutes, EventTargetUrl, QueueitToken}`. If `QueueitToken` is present, the visitor passes without queueing, and the token's `~rt_` field gives the reason. Otherwise the app shows `QueueUrl` in a WebView. |
| `POST https://{c}.queue-it.net/front-door/api/{c}/waiting-rooms/{wr}/try-pass` | Edge connector v5 "Direct Pass" [OFFICIAL-CODE] | See §1.1 |
| `POST https://{c}.queue-it.net/api/queue/verifyqidusage/{c}/{wr}/{qid}/{limit}` | Edge connector v5 "Verify Action" [OFFICIAL-CODE] | `api-key` header. 403 means over limit. |
| `GET https://{c}.queue-it.net/status/integrationconfig/secure/{c}` | Connectors [OFFICIAL-CODE] | Published integration config JSON. `api-key` header. |
| `/spa-api/queue/{c}/{e}/{q}/status` | Queue page JS [3P, undocumented] | Status polling |
| `.../challengeapi/pow/challenge/...` | Queue page JS [3P] | Proof-of-Work challenge fetch |

- **Mobile retry behavior [OFFICIAL-CODE]:**
  - Enqueue: 4xx is a hard failure (misconfiguration). Network errors and 5xx retry with exponential backoff 1, 2, 4, 8 s, then fail with "Queue-it unavailable" at 10 s or more.
  - WebView reload: backoff 1, 2, 4, 8, 16, 30 s, at most 6 attempts.
  - The SDK intercepts navigation to the target URL and pulls the `queueittoken` query parameter. Special links: `queueit://close` and `queueit://restartSession`.
  - The pass is persisted to disk "at most once".
- **Protected APIs for mobile and AJAX [OFFICIAL]** (android `documentation/protected_apis.md`; iOS README):
  - The client sends header `x-queueit-ajaxpageurl` (non-empty) plus stored Queue-it cookies.
  - If the connector decides the visitor must queue, it responds **200 OK with an `x-queueit-redirect` header** (exposed via `Access-Control-Expose-Headers`) instead of a 302.
  - The app extracts `c` and `e`, runs the enqueue/show-queue flow, then retries the call with `?queueittoken=...`.
  - This is the documented SPA/API ("peak protection for APIs") pattern.

### 3.5 Webhooks / outbound notifications
- **No public webhook or outbound event-notification API was found.** Integration is pull-based: poll the Statistics API, query the Visitor API, use the "publish to web endpoint" option of the Integration API, and use the dashboard alerts in the Premium Traffic Insights tier. **[UNCERTAIN]** Something may exist behind login.

### 3.6 Native mobile SDKs [OFFICIAL]
- Platforms: Android (`com.queue-it.androidsdk:webui` 3.1.0), iOS (`QueueITLibrary` pod 3.4.x / 3.5), React Native (`react-native-queue-it`), Cordova (`@queue-it/cordova-sdk`), and new iOS and HarmonyOS connectors announced in March 2026.
- Two-step API:
  - `tryPass` / `tryPassWithEnqueueToken` / `tryPassWithEnqueueKey` → `QueueTryPassResult {queueUrl, targetUrl, urlTTLInMinutes, queueItToken, redirectType, isPassedThrough}`.
  - `showQueue` displays the WebView.
  - Legacy one-step `run`.
- The app owns session caching: store the token and pass state with an expiry, and check it before calling `tryPass`.
- An invite code goes in the `code` query parameter. Apps may only add query parameters to the queue URL.

---

## 4. Security, anti-abuse and bot features

### 4.1 Token integrity
- **[OFFICIAL] `queueittoken` (KnownUser v3)**:
  - Fields: `e`, `q` (Queue ID), `ts` (validity expiry, epoch seconds), `ce` (cookie extendable), `cv` (cookie validity minutes), `rt` (redirect type), `h` (HMAC-SHA256 hash).
  - Format: `~`-delimited `key_value` pairs, e.g. `e_myevent~q_<guid>~ts_1600000000~ce_true~rt_queue~h_<hex>`.
  - **[3P/OFFICIAL-CODE]** The hash is HMAC-SHA256 with the per-event/customer secret over the token string before `~h_`.
  - Tokens are validated locally by the connector: **no call to Queue-it is needed to validate a returning visitor**, a key scalability property.
  - The precise field list belongs to the SDK agent's scope.
- **[OFFICIAL] Enqueue token (QT1)**, from the `@queue-it/queue-token` README:
  - Format `header.payload.hash`, each part Base64Url.
  - Header: `{typ:"QT1", enc:"AES256", iss, exp?, ti (unique token id; replay protection), c, e?, ip?, xff?}`.
  - Payload (AES-256 encrypted): `{r? relative quality, k? unique key, cd? custom data}`.
  - Signed with SHA-256 using the same secret. The event secret is used if `e` is present, otherwise the account default key.
  - `ip` is validated against the client IP before a Queue ID is issued.
  - An optional **token-identifier prefix** (`PREFIX~GUID`) is passed back to the target in the KnownUser token. This ties the post-queue session to the pre-queue session.
- **[OFFICIAL] Enqueue key**: a plain visitor-identification key (email, account ID, promo code) passed to the queue. Uniqueness can be enforced, giving **one place per key**. An enqueue token can be **required** to enter. (developers/bots-abuse-management)

### 4.2 Bot and abuse feature set [OFFICIAL]
Most of these require the "Bots & Abuse" subscription feature (Basic and Premium).

- **Proof-of-Work challenge**:
  - The browser solves a hash puzzle. Invisible to humans, costly for bot farms.
  - Configured on the event's "Bots and Abuse" tab.
  - Case figures: about 11% of visitors blocked at a 2019 concert onsale; 39% at a 2020 airline sale.
  - **[3P]** The challenge is fetched from `/challengeapi/pow/challenge/...` and returns an input (GUID) and a zeroCount difficulty (leading zeros). Third parties call the challenge engine "BotDeflector" and describe a **"softblock"** page that decides whether a visitor may take a place in line at all. **[UNCERTAIN]** naming.
- **CAPTCHA**: three options, including Queue-it's own GDPR-friendly CAPTCHA and Google reCAPTCHA. The third is unconfirmed. Event field `CaptchaType`.
- **Traffic Access Rules**:
  - Up to **100 rules** with IF-THEN ANY/ALL logic on about 12 condition types: IP, ASN, user agent, datacenter classifier and others, with classifiers refreshed every 24 h.
  - Actions: **challenge, block, bypass** (e.g. staff).
  - Enforced on Queue-it infrastructure and live on publish, with no redeploy.
- **Invite-only waiting room**:
  - The operator uploads or generates identifiers (emails, random codes).
  - Entry is via a signed/encrypted link containing the identifier, or via an **identifier entry page** with **email verification** (a code is emailed and entered) or **access codes**.
  - Visitor reports include the enqueue token ID.
- **Unique visitor enforcement**: one queue spot per identifier. Alerts when one IP holds many spots. The new `Queue-it-visitorsession` cookie links multiple Queue IDs to one browser.
- **IP binding**: validates that the same visitor enters and leaves the queue (hashed IP in the connector cookie).
- **Transaction validation / Cancel action**: invalidates a session after checkout.
- **Verify Action / QueueIdUsageLimit**: anti cookie-sharing, server-counted (§2.3).
- **Diagnostics and rejected metrics**: the dashboard shows "rejected" metrics (CAPTCHA/PoW failures) and abuse visibility.
- **Hype Event Protection** (2025, with Akamai): Akamai Bot Manager plus the waiting room.
  - An enqueue token proves the visitor passed bot screening before joining.
  - The queue "buys time" for detection, and detection is kept invisible so bot operators can't retool.
- **Data**: Queue-it states "no sensitive data goes through Queue-it". Custom data is attached to Queue IDs by customers.

### 4.3 Integration security trade-offs [OFFICIAL]
- **Client-side JS only** (`queueclient.min.js` plus a config loader with `data-queueit-c`, `data-queueit-intercept-domain`, `data-queueit-intercept`) can be bypassed by editing or blocking the script. Queue-it says fewer than 1% of visitors try. A mitigation is to show a blank page when the script is disabled. Not suitable where bots are a concern.
- **Server-side or edge connectors** give an unskippable queue. Queue-it's "golden standard" is a server-side or edge connector combined with the JS connector (for AJAX/SPA).
- **[OFFICIAL] Behaviour on failure:**
  - v≤4 depends on Queue-it being reachable for every protected first request (fail-closed risk).
  - v5 Direct Pass fails open (3-minute timeout cookie).
  - Verify Action fails closed.

---

## 5. Integration options [OFFICIAL]
- **Client-side**: JavaScript connector (page loads plus AJAX interception).
- **Server-side KnownUser SDKs**: ASP.NET, ASP.NET Core, Java/Jakarta, PHP (4.4 in Mar 2026), Node.js/JavaScript, Python, Ruby, Go and others (KnownUser v3 open source under MIT on github.com/queueit; v4/v5 guides behind GO login).
- **Edge connectors**:
  - Akamai: EdgeWorkers, plus a native "Visitor Prioritization Powered by Queue-it" property behavior where Queue-it hosts the EdgeWorker.
  - Cloudflare Workers, AWS CloudFront (Lambda@Edge), Fastly Compute, Azure Front Door, Tencent EdgeOne, Google Cloud Service Extensions.
  - Status as of 2026-07: Akamai, CloudFront and Cloudflare are at v5.0 GA.
- **Mobile**: WebView-based SDKs (§3.6), plus hybrid protection of backend APIs via a server-side connector (§3.4).
- **Other**: Salesforce Commerce Cloud SFRA cartridge, and a Cordova plugin.

---

## 6. Analytics and monitoring exposed [OFFICIAL]
- **GO Platform "Queue view"**: traffic inflow, visitors in the waiting room, **unused queue numbers**, current expected wait time, total outflow, max outflow per minute, and rejected (fraud) metrics. Real-time and historical.
- **Diagnostics tab** (free): Expired Queue IDs and Exceeded Redirects.
- **Visitor Details**: inflow time series filterable by waiting room, inflow type, country, region, city, device, referrer, and **data center**.
- **Explorer**: all requests.
- **Traffic Insights**: requests per minute, CAPTCHAs solved, PoW rejected, and more. Basic tier keeps 6 h of data; **Premium** keeps 14 days and adds **alerts**.
- **Statistics API**: §3.3 (this is what a customer would scrape to Prometheus, as the dapperlabs exporter does).
- **Status page**: status.queue-it.com, about 4–10 components including CDN assets.queue-it.net / static.queue-it.net and Queue-it GO. Third-party trackers disagree on incident counts. Queue-it also uses Pingdom for public uptime monitoring.

---

## 7. SLAs, scale, hosting, privacy
- **SLA [OFFICIAL]**: the Enterprise tier includes an SLA with "guaranteed availability" and priority response. **No percentage was found publicly.** The Enterprise SLA template (dated 2023-01-01) appears in a Texas DIR contract but could not be read. "100% uptime during registrations" is a customer quote, not a contract term. **[UNCERTAIN]**
- **Scale claims [OFFICIAL / partner marketing]**:
  - Cumulative visitors: 1B (~2016), 2B (2017), 4B (2018), 20B+, and "75+ billion users through our waiting rooms".
  - 2025 figures: 38B+ visitors "orchestrated" and 2B+ through waiting rooms.
  - Akamai's case study: "31B visitors annually", 750M visitors/month, and 100,000+ requests/minute.
  - The figures use inconsistent metrics, and none is an audited per-event peak.
- **Hosting [OFFICIAL]**:
  - AWS, inside a VPC, using 10+ core AWS services.
  - Multi-region, with each region using **at least 3 AZs**.
  - Customers are grouped into **at least 3 segments per region by subdomain**. This is cell-like isolation that aids multi-tenancy blast-radius control (see the HA white paper agent).
- **Data residency [OFFICIAL]** (sub-processor list v12):
  - AWS **US (Oregon, N. Virginia)** for North American customers.
  - **EU (Ireland, Stockholm)** for EU and other global customers.
  - **Japan** for APAC.
  - Region is tied to customer location. Self-selection is not documented. **[UNCERTAIN]**
- **Privacy [OFFICIAL]**:
  - Collects device type, IP and browser version for analytics and bot mitigation. The IP is checked while visitors wait.
  - Data is encrypted in transit and at rest. A data retention policy removes sensitive data, and customers can request deletion.
  - Queue-it is a GDPR/UK-GDPR processor and a CCPA service provider, with Art. 32 measures. Claims PCI DSS and HIPAA alignment.
  - GO supports SSO (Entra ID / OIDC) since Jan 2025.
  - Waiting-room session cookies are "essential" (no consent needed).
- **Pricing model [OFFICIAL]**: based on visitor volume (e.g. a tier with 1M visitors/month via 24/7 protection), features (API, Bots & Abuse, invite-only, server-side connectors), and active waiting rooms. Enterprise is custom. The API is an add-on on the entry tier.

---

## 8. Architectural takeaways for our design [INFERRED]
1. **Split data plane and control plane.**
   - Data plane: the connector at edge or server, "QueueFront" (queue pages, status polling, enqueue, front-door try-pass, verify-QID, challenge API), and static assets on a CDN.
   - Control plane: GO portal, api2 REST, and integration-config publishing.
   - Connectors pull config with a short TTL (60 s + 60 s SWR), so control-plane outages don't stop admission.
2. **Stateless, signed tokens** (HMAC-SHA256, per-event secret, expiry) let returning visitors be validated at the edge with no call home. Only first contact and the queue page itself hit Queue-it.
3. **Rate-based admission** (visitors/minute) with:
   - a released-position cursor;
   - FIFO by arrival, or a randomized cohort for the pre-queue;
   - separate counting of first redirects vs repeats;
   - expiry of unclaimed numbers ("old queue numbers");
   - a max-redirects-per-Queue-ID limit;
   - Queue-ID validity windows.
4. **Room state machine:** Idle, PreQueue, Queue, PostQueue, with Paused/Disabled overlays, SafetyNet (Visible-at-Peak) dormancy, and per-state "logic" (pass through, show page, or redirect).
5. **Abuse controls on the critical path:**
   - PoW or CAPTCHA before a Queue ID is issued (softblock);
   - access rules on Queue-it infrastructure;
   - enqueue tokens/keys with uniqueness;
   - IP binding;
   - server-counted Queue-ID usage (fail-closed);
   - visitor-session linking.
6. **Mixed fail-mode policies:** the non-queue path fails open (v5 Direct Pass), while anti-sharing verification fails closed. Design the same choice explicitly per endpoint.
7. **Multi-tenancy:** per-customer subdomain, cell or segment sharding (≥3 per region), and regional residency by customer.
8. **APIs:** RESTful v2 with an API key header; low management rate limits (10/min/event) protect the control plane; statistics as per-minute series; numeric values serialized as strings (a legacy quirk not worth copying).

---

## 9. Open questions / unknowns
- Exact current Management, Visitor and Integration API paths, schemas and error codes. The Swagger at api2.queue-it.net was not reachable.
- Whether "dynamic/automatic outflow" exists. Only manual and API control is documented.
- The precise Visible-at-Peak activation rule: inflow threshold vs max outflow. The deactivation condition is "queue empty".
- The full Queue-it-domain cookie table (names and TTLs). Sources conflict.
- The third CAPTCHA option, and BotDeflector/softblock naming in official docs.
- The SLA percentage and service credits.
- Webhooks: none found.
- How the ETA is computed: likely (position − released cursor) ÷ outflow, adjusted by the observed redirect rate. Undocumented.

---

## Source references

### Official: queue-it.com / queue-it.net (read via search summaries)
- https://queue-it.com/developers/how-queue-it-works
- https://queue-it.com/how-does-queue-it-work
- https://queue-it.com/developers/rest-api/
- https://queue-it.com/blog/integration-api/
- https://queue-it.com/developers/connectors/
- https://queue-it.com/developers/connectors/akamai-connector/
- https://queue-it.com/developers/connectors/cloudflare-connector/
- https://queue-it.com/developers/connectors/cloudfront-connector/
- https://queue-it.com/developers/bots-abuse-management/
- https://queue-it.com/developers/monitoring-reporting/
- https://queue-it.com/developers/custom-waiting-room-themes
- https://queue-it.com/blog/first-in-first-out-randomization
- https://queue-it.com/pre-queue
- https://queue-it.com/product/scheduled/
- https://queue-it.com/product/24-7-protection/
- https://queue-it.com/product/24-7-peak-protected/
- https://queue-it.com/online-traffic-management/
- https://queue-it.com/orchestration-rules/
- https://queue-it.com/blog/traffic-access-rules
- https://queue-it.com/blog/rate-based-queuing/
- https://queue-it.com/blog/diagnostics-tab/
- https://queue-it.com/blog/custom-waiting-room-experience/
- https://queue-it.com/blog/proof-of-work-block-bad-bots/
- https://queue-it.com/blog/block-bots-captcha/
- https://queue-it.com/blog/bot-protection-24-7/
- https://queue-it.com/blog/bot-abuse-defenses/
- https://queue-it.com/blog/invite-only-waiting-room/
- https://queue-it.com/blog/exclusive-access-waiting-room/
- https://queue-it.com/lp/bot-protection
- https://queue-it.com/bypass-online-queue
- https://queue-it.com/blog/edge-computing-integration/
- https://queue-it.com/blog/whats-new-in-connectors/
- https://queue-it.com/blog/whats-new-january-2025/
- https://queue-it.com/blog/whats-new-august-2025/
- https://queue-it.com/blog/whats-new-november-2025/
- https://queue-it.com/blog/whats-new-march-2026/
- https://queue-it.com/blog/hype-event-protection-waiting-room/
- https://queue-it.com/traffic-control-insights
- https://queue-it.com/blog/security-privacy-availability-faqs/
- https://queue-it.com/trust-center/privacy/
- https://queue-it.com/data-processing-agreement/
- https://queue-it.com/data-processing-agreement-sub-processors/ (and the PDF https://queue-it.com/media/kfkpz4kt/queue-it-sub-processor-v12.pdf)
- https://queue-it.com/cookie-statement-user/ (PDF: https://queue-it.com/media/ok2fqdoj/cookie-statement-users.pdf)
- https://queue-it.com/media/4zjjdnrg/queue-it-quick-start-guide-with-integration-rules.pdf
- https://queue-it.com/pricing/
- https://queue-it.com/queue-it-essentials-pricing/
- https://queue-it.com/news/queue-it-surpasses-10-billion-visitors-as-websites-see-unprecedented-demand/
- https://queue-it.com/why-queue-it
- https://api2.queue-it.net/SecurityAndData
- Help center articles:
  - https://helpcenter.queue-it.net/en/articles/600366-what-does-it-mean-when-a-waiting-room-is-paused
  - https://helpcenter.queue-it.net/en/articles/600385-my-queue-page-shows-the-waiting-room-has-ended-what-does-it-mean
  - https://helpcenter.queue-it.net/en/articles/600370-how-is-it-possible-that-my-expected-time-of-arrival-to-the-website-changes
  - https://helpcenter.queue-it.net/en/articles/568032-how-can-i-transfer-my-place-in-the-queue-to-another-device
  - https://helpcenter.queue-it.net/en/articles/600376-what-happens-when-it-is-my-turn
  - https://helpcenter.queue-it.net/en/articles/600374-what-happens-if-i-miss-my-turn
  - https://helpcenter.queue-it.net/en/articles/600387-why-do-i-end-up-in-the-queue-over-and-over-again

### Official code (read directly)
- https://github.com/queueit/android-webui-sdk (QueueITApiClient.java, QueueITWaitingRoomProvider.java, RedirectType.java, QueueActivityBase.java, documentation/protected_apis.md)
- https://github.com/queueit/ios-webui-sdk
- https://github.com/queueit/react-native-queue-it
- https://github.com/queueit/QueueToken.V1.JAVA
- https://www.npmjs.com/package/@queue-it/queue-token (v1.0.5 README)
- https://www.npmjs.com/package/@queue-it/fastly (v5.5.0 src: fastlyDirectActionProvider.ts, fastlyVerifyActionService.ts, integrationConfigProvider.ts, requestResponseHandler.ts)
- https://www.npmjs.com/package/@queue-it/connector-javascript (v5.1.0 dist: userInQueueService.js)
- https://github.com/queueit/api-documentation (Java Sample against /2_0/event)

### Partner and third-party
- https://aws.amazon.com/blogs/apn/how-to-manage-peak-traffic-on-aws-using-queue-its-virtual-waiting-room [partner]
- https://akamai.com/resources/partner-story/queue-it ; https://www.akamai.com/blog/security/2025/oct/protect-hype-events-bot-proof-launches-akamai-queue-it ; https://techdocs.akamai.com/property-mgr/docs/visitor-prioritization-queueit [partner]
- https://github.com/gfish/queue_it (legacy API v2-beta client, KnownUser v2 MD5) [3P]
- https://github.com/dapperlabs-platform/queue-it-prometheus-exporter (Statistics API usage) [3P]
- https://pkg.go.dev/github.com/etaaa/Queue-it-Proof-of-Work ; https://github.com/glizzykingdreko/botdeflector-bypass (PoW/softblock naming only; not used for procedures) [3P]
- https://rdrr.io/github/benjaminguinaudeau/systemr/f/lab.Rmd (spa-api status path observation) [3P]
- https://statusgator.com/services/queue-it ; https://isdown.app/status/queue-it [3P]
- https://help.sideshow.com/article/172-queue-it-waiting-rooms ; https://creativememories.zendesk.com/hc/en-us/articles/12123582024077 (customer FAQs) [3P]
- https://www.g2.com/products/queue-it/reviews ; Trustpilot reviews (user anecdotes) [3P]
- https://blog.crawlex.net/blog/queue-it-architecture/ (seen in results only, not relied on) [3P]
