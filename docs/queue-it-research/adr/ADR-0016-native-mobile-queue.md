# ADR-0016 — Native mobile queue screens over the same Front API
**Status:** Accepted (architecture revision 3 approved 2026-12-20) · **Date:** 2026-12-20

## What Queue-it does
- Mobile SDKs (iOS/Android) open the queue page in a **WebView**, using `tryPass` / enqueue APIs. They intercept the navigation back to the target to extract `queueittoken`. **CONFIRMED-CODE** (doc 10, research 01).
- There is also an API-header protocol for protected APIs.

## Context
- Tazkarti's native apps are **still in development**. You decided (D12) they will use **native queue screens**, not a WebView.

## Decision
- **No separate mobile backend.** The app talks to the same Front API endpoints as the web queue page (doc 40 §4).
- **Flow:**
  1. A protected Tazkarti API returns `403` with `X-Flowgate-Queue: {rid}` and `{code: "QUEUE_REQUIRED", rid, enqueueUrl}`. The connector answers this way for API clients instead of a 302.
  2. The app opens its native queue screen. It calls `challenge` (or sends an attestation, D19) and then `enqueue`, with the Tazkarti JWT for hot rooms (D6).
  3. It stores the signed ticket in the **Keychain / Android Keystore**, so the place survives an app restart.
  4. It polls the **Cloudflare-cached `/state`** at the server-directed interval and computes eligibility and ETA locally, as the web page does.
  5. It calls `redeem` and then retries the original API with `X-Flowgate-Token`.
  6. The connector returns `X-Flowgate-Session`, an HMAC session token. The app sends it instead of a cookie.
- The token never leaves the app, so **no deep links or custom URL schemes** are needed. This removes a hijacking risk.
- Native UI: AR/EN with RTL, pre-queue countdown, "your place is drawn at the start" (D10), and a phase-3 push hook (D13).

## Why this fits
- One protocol and one set of conformance vectors for web and mobile (ADR-0008).
- Native screens give a better user experience and keep the place in secure storage.

## Alternatives considered
| Option | Why not chosen |
|---|---|
| WebView of the web queue page (Queue-it style) | Your decision D12. Also needs a link-interception or deep-link step to hand the token back |
| Dedicated mobile queue API | Duplicates logic and fairness rules |

## Consequences
- **+** The same fairness, tokens and limits on every channel; app teams get a stable contract now.
- **−** App teams must implement the polling, ETA and Ed25519 ticket verification. We will publish a reference client and test vectors.
- **−** Memory-hard PoW is heavy on low-end phones. **D19:** Play Integrity / App Attest plus a lower PoW difficulty for attested apps.
- **−** The apps are not ready yet. Until they ship, mobile API routes stay protected by the header protocol with a simple "please wait" fallback.
