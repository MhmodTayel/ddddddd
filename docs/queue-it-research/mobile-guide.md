# FlowGate mobile guide (iOS and Android)

For the Tazkarti app teams. It describes how a native app joins the FlowGate waiting room (ADR-0016, decision D12/D19).
There is no WebView and no deep link: the app talks to the same Front API as the web queue page.

**What you get from us**

| Thing | Where |
|---|---|
| Reference client (TypeScript, one file per concern; port it) | `packages/client-reference/src` |
| Conformance vectors (JSON; your Swift/Kotlin code must pass them) | `packages/client-reference/vectors/*.json` |
| Real-stack test showing the whole run | `packages/client-reference/test/e2e.test.ts` |
| Protocol shapes | `packages/protocol/src/contract.ts` |

Read the reference client first: `client.ts` is the protocol (about 400 lines), `status.ts` is the screen logic, `native.ts`/`session.ts` are the connector headers.

---

## 1. The flow

```
 App                         Tazkarti API + connector              FlowGate Front API / CDN
  │  GET /book/...  x-flowgate-client: native ─▶│                              │
  │◀─ 403 {code:QUEUE_REQUIRED,rid,enqueueUrl}  │  header x-flowgate-queue: rid│
  │                                              │                              │
  │  (open the native queue screen)              │                              │
  │  GET  /v1/rooms/{rid}/info ─────────────────────────────────────────────────▶│ room title, startsAt, bookingWindowSec, showUsersAhead
  │  [GET /v1/attest/nonce?rid=… → platform attestation]  (optional, lowers PoW)  │
  │  POST /v1/rooms/{rid}/challenge  {attestation?} ─────────────────────────────▶│ signed challenge (nonce, diff)
  │  solve proof of work (scrypt, §5)                                             │
  │  POST /v1/rooms/{rid}/enqueue  (+ Authorization: Bearer <Tazkarti JWT>) ─────▶│ 201 {ticket, qid, phase}
  │  store ticket in Keychain / Keystore                                          │
  │  loop: GET /v1/rooms/{rid}/state  (CDN, every pollAfterSec ± 20 %) ──────────▶│ signed state (JWS)
  │        verify signature, compute eligibility + users ahead + ETA locally      │
  │  eligible:  POST /v1/rooms/{rid}/redeem {ticket} ────────────────────────────▶│ {admissionToken, expiresIn ≤ 120}
  │  GET /book/...  x-flowgate-client: native, x-flowgate-token: <admissionToken> ─▶│
  │◀─ 200 + response header x-flowgate-session: <session>                        │
  │  keep the session; send x-flowgate-session on every later request            │
```

The protected API call is repeated exactly as the user made it; only the headers change.

## 2. Step by step

### 2.1 Recognise "queue required"

Send **`x-flowgate-client: native`** on every request to Tazkarti APIs. When the visitor must queue, the connector answers:

```
HTTP/1.1 403
x-flowgate-queue: derby-2026
cache-control: no-store
{"code":"QUEUE_REQUIRED","rid":"derby-2026","enqueueUrl":"https://queue.tazkarti.com/v1/rooms/derby-2026/enqueue"}
```

Treat it as queue-required only if **all** hold: status 403, header `x-flowgate-queue` present, JSON `code == "QUEUE_REQUIRED"`, body `rid` equals the header. A plain 403 from the backend is not a queue (vector file `native-queue.json`).
The base URL for all Front API calls is the origin of `enqueueUrl`. Remember the original request so you can replay it later.

### 2.2 Room info

`GET /v1/rooms/{rid}/info` (CDN, 60 s): `title`/`venue` (en/ar), `startsAt`, `bookingWindowSec` (how long an eligible visitor has to book), `showUsersAhead` (**if false, never show a number of people ahead**: progress and ETA only), `identityPolicy`.

### 2.3 Join (challenge → PoW → enqueue)

1. `POST /v1/rooms/{rid}/challenge` with body `{}` (or an attestation, §3). Response `{challenge, algo:"scrypt-lz"}`. `challenge` is a JWS; read its payload (base64url JSON): `nonce`, `diff`, `exp` (valid 120 s), `att` (set when your attestation was accepted).
2. Solve the proof of work (§5).
3. `POST /v1/rooms/{rid}/enqueue`:
   ```json
   {"challenge":"<jws>","solution":"<counter>","target":"<original request URL>","idempotencyKey":"<uuid>","locale":"ar"}
   ```
   - `target` must start with one of the room's allowed prefixes, otherwise `400 BAD_REQUEST`.
   - Rooms with `identityPolicy: "required"` need `Authorization: Bearer <Tazkarti user JWT>`; without it you get `403 ROOM_REQUIRES_LOGIN`.
   - Response `201` (new) or `200` (`existing: true`, you were already queued): `{ticket, qid, phase, stateUrl, existing}`. `phase` is `"pre"` (pre-queue: your place is drawn at the start, D10) or `"q"` (FIFO, you joined after the start).
4. Retry rule: if enqueue fails with a network error, `429` or `5xx`, **retry the same challenge, solution and `idempotencyKey`**. The server derives your place from them, so a lost reply can never create a second place. Only get a new challenge after `CHALLENGE_FAILED`.

### 2.4 Store the ticket

Save the ticket JWS (and `qid`) in the **iOS Keychain** (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) or **Android Keystore-backed EncryptedSharedPreferences**. On app start, if a ticket for the room exists and has not expired (`exp` claim, epoch seconds), skip the join and go straight to polling: the user keeps their place across restarts. A ticket is a bearer secret: never log it, never put it in a URL, never back it up to the cloud.

### 2.5 Poll the state and compute everything locally

`GET /v1/rooms/{rid}/state` returns a compact JWS (`typ: flowgate-state+jws`) that the CDN caches for 1 s. Every client sees the same document, so the screen is computed on the device:

1. Verify: header `alg` must be `EdDSA`, `typ` must be exactly `flowgate-state+jws`, `kid` must be in the JWKS (`GET /.well-known/flowgate-jwks.json`, cache it; on an unknown `kid` refetch it once), the Ed25519 signature must verify, and the payload `rid` must be your room.
2. Staleness guard (review H5): keep a watermark `v` and the `issuedAt` of the newest state you have seen. Ignore a state whose `v` is lower than the watermark (a stale CDN edge), **unless its `issuedAt` is newer than the newest state seen**: after a disaster-recovery restore `v` can be lower, so accept that state and reset the watermark to its `v`. Keep showing the last accepted state when you drop one.
3. Resolve your sort key `k`: FIFO tickets carry `k` in the ticket claims. Pre-queue tickets carry `ke`; decrypt it (AES-256-GCM, §4) with `state.revealKey` once that is non-null (from the start of the queue). Before that you only know you are in the pre-queue.
4. Derive the screen (same as the web page; vectors `eligibility.json`):

   | Condition (in this order) | Screen |
   |---|---|
   | `phase` is `post` or `dormant` | ended |
   | not eligible and ticket `exp` is past | expired: join again |
   | `k ≤ theta` | **your turn** → redeem now |
   | `phase == paused` | paused (keep polling) |
   | `phase` is `pre` or `idle` | pre-queue countdown to `startsAt`; no position (D10) |
   | `k` unknown | "drawing your place" |
   | otherwise | waiting: users ahead + ETA below |

   `usersAhead`: cohort keys (`k < 2^52`): `max(0, floor(k / 2^52 × cohortN) − admittedCohort)`; FIFO keys: `max(0, cohortN − admittedCohort) + max(0, (k − 2^52) − 1 − admittedSeq)`; then `min(…, usersAheadCap)` if the cap is set.
   `etaSec = ceil(usersAhead / rate × 60)` with `rate = rateObservedPerMin` if > 0, else `rateTargetPerMin`; no ETA if the rate is 0.
   All keys are integers below 2^53: use 64-bit integers (Swift `Int`/`UInt64`, Kotlin `Long`), never `Float`.
5. Poll interval (review H16, ADR-0006): **`min(pollAfterSec, max(1, etaSec / 2))`, then ±20 % random jitter, never below 1 s**: `delay = min(max(1, pollAfterSec), max(1, etaSec / 2)) × 1000 × (0.8 + 0.4 × random)` ms, where `etaSec` is your own computed ETA (above); with no ETA (unknown, pre-queue) use `pollAfterSec` alone. After an error (network, 5xx, bad signature): exponential backoff `min(30, 2^n)` seconds (n = consecutive failures, at least 1) with the same jitter. Never poll faster, never poll in parallel. Pause polling in the background if your platform suspends the app; on return, poll once immediately.
6. Optional: `GET /v1/rooms/{rid}/tickets/{qid}` (header `x-flowgate-ticket: <ticket>`) returns `eligibleUntil` (epoch ms, server time) for the booking countdown. Call it **once** when you first become eligible (limit: 1 per 30 s per ticket; `429 TOO_MANY_REQUESTS` with `Retry-After`). If it fails, count down `bookingWindowSec` from the moment you saw "your turn".

### 2.6 Redeem and retry the API call

`POST /v1/rooms/{rid}/redeem` with `{"ticket":"<jws>"}` → `{redirectUrl, admissionToken, expiresIn}`.

- `425 NOT_YET_ELIGIBLE`: you called too early; keep polling.
- `425 RATE_LIMITED` + `Retry-After`: the admission bucket is full right now; wait that long (plus jitter) and call again. Your turn is not lost.
- `410 ELIGIBILITY_EXPIRED`: you did not redeem within the booking window; the place is gone, offer "join again".
- `429 MAX_REDIRECTS`, `403 CANCELLED`, `409 ALREADY_USED`: the ticket cannot be used again.

Replay the original protected request within `expiresIn` (≤ 120 s) with:

```
x-flowgate-client: native
x-flowgate-token: <admissionToken>
```

The admission token is **single use** and bound to this room: do not log it and do not send it to any other host.

### 2.7 The session

The successful response carries `x-flowgate-session: <value>`. Store it (Keychain/Keystore), per room, and send it as `x-flowgate-session` with every later request to the protected API (this replaces the web cookie). Read the header from **every** response and replace the stored value when it is present (sliding sessions are re-issued). When the API later answers `403 QUEUE_REQUIRED` again, the session is over: delete it and queue again. Once you have the session, delete the stored ticket.

### 2.8 Leaving

`POST /v1/rooms/{rid}/tickets/{qid}/cancel` with header `x-flowgate-ticket`. Then delete the ticket. Do this when the user taps "leave the queue".

---

## 3. App attestation (D19): optional, lowers the proof of work

Genuine apps can prove themselves to get a lower PoW difficulty (`attestedPowDiff` of the room, set by operators). **Attestation never blocks anyone**: if it is absent, expired, invalid or the verifier is down, you simply get a normal challenge. Check `att` in the challenge payload to see whether it was accepted.

### 3.1 The request binding (nonce)

Every attestation is bound to the room, the caller's network and the current minute:

```
nonce = base64url( SHA-256( rid "\n" ipPrefixHash "\n" minute ) )      minute = floor(unixSeconds / 60)
```

`ipPrefixHash` is a server-side keyed hash of your IP prefix, so **you cannot compute it: ask the server**:

```
GET /v1/attest/nonce?rid={rid}         → {"nonce":"…43 chars…","expiresInSec":60..120}
GET /v1/attest/nonce                   → registration nonce (iOS key registration only)
```

A nonce is accepted for the minute it was issued in and the next one. Request it right before attesting, from the same network that will send the challenge request (a Wi-Fi ↔ cellular switch in between invalidates it: just retry or continue without attestation).

### 3.2 Android: Play Integrity

1. Request a **standard** integrity token with `setNonce(nonce)` (the nonce string exactly as received; it is already URL-safe base64, 43 characters) and your Cloud project number.
2. `POST /v1/rooms/{rid}/challenge` with
   ```json
   {"attestation":{"platform":"android","token":"<integrity token>"}}
   ```
The server decodes the token with Google, and accepts it only if: package name = ours, app verdict `PLAY_RECOGNIZED`, device verdict contains `MEETS_DEVICE_INTEGRITY`, token is fresh (≤ 5 min), nonce matches. Basic-integrity-only devices (rooted, emulators) get the normal challenge.

### 3.3 iOS: App Attest

*Once per install* (store the `keyId` in the Keychain):

1. `let keyId = try await service.generateKey()`
2. `GET /v1/attest/nonce` (no `rid`) → `nonce`
3. `let attestation = try await service.attestKey(keyId, clientDataHash: SHA256(Data(nonce.utf8)))`
4. `POST /v1/attest/ios/register` `{"keyId":"<keyId as returned by iOS>","attestation":"<base64 of the attestation object>","challenge":"<nonce>"}` → `204`.
   `409 ALREADY_USED` means this key is already registered (fine). `400` means rejected (details are deliberately not returned); generate a new key and try again later. If the user reinstalls, repeat.

*Per join:*

1. `GET /v1/attest/nonce?rid={rid}` → `nonce`
2. `let assertion = try await service.generateAssertion(keyId, clientDataHash: SHA256(Data(nonce.utf8)))`
3. `POST /v1/rooms/{rid}/challenge`
   ```json
   {"attestation":{"platform":"ios","keyId":"<keyId>","token":"<base64 of the assertion>"}}
   ```
   Each assertion is single-use (the counter must increase). Never reuse one. Build a fresh assertion per challenge request.

### 3.4 What the backend needs configured

| Platform | Environment (Front API) | Notes |
|---|---|---|
| Android | `PLAY_INTEGRITY_CREDENTIALS_JSON` (service-account JSON or path), `PLAY_INTEGRITY_PACKAGE_NAME` | Link the app in Play Console → App integrity; grant the service account the *Play Integrity API* role; mind Google's daily decode quota (default 10 000/day) and request an increase before a big sale. The attestation is only checked when the room has an `attestedPowDiff` lower than its `pow.diff`. |
| iOS | `APP_ATTEST_APP_ID` = `<TeamID>.<BundleID>`, `APP_ATTEST_ENV` = `production` or `development` | Builds from Xcode/TestFlight use the **development** App Attest environment and the backend must run with `development` for them (production keys are rejected there and vice versa). |
| Both | Room setting `attestedPowDiff` (admin console / config snapshot) | `null` = no discount. |

Without these, the app still works; everyone solves the normal difficulty.

---

## 4. Ticket, state and `ke` formats

- **JWS**: compact `b64url(header).b64url(payload).b64url(signature)`, header `{alg:"EdDSA",kid,typ}`. `alg` other than EdDSA → reject. `typ` must match the token kind: state `flowgate-state+jws`, ticket `flowgate-ticket+jws`, challenge `flowgate-chal+jws`, admission `flowgate-adm+jws`. Ed25519 raw 64-byte signature over the ASCII `header.payload`.
- **The ticket's signature is checked by the server, not by you**: ticket keys are not published in the JWKS. Decode its claims (`rid`, `qid`, `k`/`ke`, `tgt`, `exp`, `ph`), check `typ`/`alg`/`rid`/`exp`, and treat the rest as display data. State and the JWKS are the only things you verify cryptographically.
- **`ke`** (pre-queue tickets): `base64url( iv[12] ‖ ciphertext[8] ‖ tag[16] )`, AES-256-GCM, key = `base64url`-decoded `state.revealKey` (32 bytes), no AAD, plaintext = `k` as 8-byte big-endian unsigned integer.
- Times: JWS claims are epoch **seconds**; `state.issuedAt`, `eligibleUntil` are epoch **milliseconds**.

## 5. Proof of work

`scrypt(password = UTF8(nonce + ":" + solution), salt = UTF8("flowgate-pow"), N = 1024, r = 8, p = 1, dkLen = 32)`; the digest must start with at least `diff` zero **bits**. `solution` is the smallest decimal counter string (`"0"`, `"1"`, … no leading zeros) that satisfies it; the server accepts any canonical decimal up to 16 digits. Run it off the UI thread. Each extra bit of `diff` doubles the expected work, and scrypt is memory-hard, so benchmark on your slowest supported phone: the room's `diff` is tuned for the web, and attested apps get the lower `attestedPowDiff`. Vectors: `pow.json`.

## 6. Error codes

Errors are `application/problem+json`: `{type, title, status, code, retryAfterSec?}`. Branch on `code`.

| code | HTTP | Meaning / what the app does |
|---|---|---|
| `ROOM_NOT_FOUND` | 404 | wrong `rid` |
| `ROOM_NOT_OPEN` | 425 | not open for joining yet: show the countdown (`info.startsAt`), retry later |
| `ROOM_PAUSED` | 423 | paused by operators: wait |
| `ROOM_ENDED` | 410 | over: show "ended" |
| `ROOM_REQUIRES_LOGIN` | 403 | send the Tazkarti JWT as `Authorization: Bearer` (or ask the user to log in) |
| `CHALLENGE_FAILED` | 403 | challenge expired/wrong IP/PoW rejected/replayed: fetch a **new** challenge |
| `CAPTCHA_REQUIRED` | 403 | the room demands a CAPTCHA, which native apps do not support: show a "use the website" message |
| `BLOCKED_BY_RULE` | 403 | blocked by an operator rule: show a generic "cannot join" message (no details) |
| `ALREADY_IN_QUEUE` | 409 | (internal; enqueue returns 200 `existing:true` instead) |
| `INVALID_TICKET` | 401 | ticket forged/expired/for another room: drop it and join again |
| `NOT_YET_ELIGIBLE` | 425 | redeem too early: keep polling |
| `RATE_LIMITED` | 425 | redeem bucket full: wait `Retry-After`, redeem again |
| `ELIGIBILITY_EXPIRED` | 410 | booking window missed: join again |
| `MAX_REDIRECTS` / `CANCELLED` / `ALREADY_USED` | 429 / 403 / 409 | ticket spent: join again |
| `TOO_MANY_REQUESTS` | 429 | you polled `tickets/{qid}` too often: honour `Retry-After` |
| `BAD_REQUEST` | 400 | bad body or `target` not allowed |
| `UNAVAILABLE` | 503 | FlowGate fails **closed**: retry after `Retry-After` with backoff; do not bypass |
| `INTERNAL` | 500 | retry with backoff |

Retry only `UNAVAILABLE`, `INTERNAL`, `TOO_MANY_REQUESTS`, 502/504 and network errors (and `RATE_LIMITED` on redeem). Everything else is a decision, not a glitch.

## 7. Test vectors

`packages/client-reference/vectors/`: all values are fixed and generated by `pnpm --filter @flowgate/client-reference vectors`; do not edit by hand.

| File | Covers |
|---|---|
| `jws-verification.json` | JWKS + state/ticket JWS: valid cases and rejections (`expired`, `bad_typ`, `unknown_kid`, `bad_signature`, `bad_alg`, `malformed`) |
| `ke.json` | `ke` decryption with the reveal key (`k` boundaries) |
| `eligibility.json` | `k` + state → eligible / users ahead / ETA / screen status (cohort, FIFO, cap, zero rate, pre-queue, paused, ended, expired) |
| `pow.json` | nonce, diff, solution, scrypt digest, leading zero bits |
| `native-queue.json` | recognising `QUEUE_REQUIRED` |
| `polling.json` | poll and backoff delays for given random values |

`packages/protocol/test/vectors/protocol.json` additionally has the hashes, session cookie and admission token vectors. Your CI must run all of them.

## 8. What NOT to do

- Do **not** open the queue page in a WebView or register a deep link / custom URL scheme for the token. The token never leaves the app.
- Do **not** compute positions from anything but the signed state; do not trust a state you did not verify; do not accept `alg: none` or another `typ`.
- Do **not** poll `state` faster than `min(pollAfterSec, max(1, etaSec / 2)) − 20 %` (and never below 1 s), in parallel, or from background tasks. Never poll `tickets/{qid}` more than once per 30 s.
- Do **not** retry non-transient errors in a loop, and do not fall through to the protected API when FlowGate returns `UNAVAILABLE`: it is failing closed on purpose.
- Do **not** store the ticket, admission token or session in `UserDefaults`/`SharedPreferences`, logs, analytics, crash reports or iCloud/Auto Backup. Keychain/Keystore only.
- Do **not** reuse a challenge, a PoW solution, an admission token or an App Attest assertion for a second request. (Reusing challenge + solution + idempotency key for the *same* enqueue retry is the one exception.)
- Do **not** show a "people ahead" number when `showUsersAhead` is false.
- Do **not** hard-code the Front API origin: take it from `enqueueUrl`.
- Do **not** make attestation a precondition of joining: its failure must fall back to the normal challenge.
- Do **not** put the user's JWT anywhere except the `Authorization` header of `enqueue`.
