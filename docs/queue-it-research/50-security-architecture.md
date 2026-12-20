# 50 — Security Architecture (Proposed)

## 1. Trust boundaries

```mermaid
flowchart LR
  subgraph Untrusted
    V[Visitor / bot]
  end
  subgraph SemiTrusted["Tazkarti apps (connector)"]
    C[Connector: holds JWKS (public) + integration HMAC key]
  end
  subgraph Trusted["FlowGate data plane"]
    F[Front API: holds Ed25519 signing keys (ticket/admission)]
    R[(Redis)]
  end
  subgraph MostTrusted["Control plane"]
    K[KMS/Vault: key material]
    A[Admin API]
  end
  V -- tickets, tokens (tamper-evident) --> F
  V -- admission token, session cookie --> C
  K -- encrypted keys at boot --> F
  K -- public JWKS --> C
```

**Principles:**
- The visitor holds only **tamper-evident** artefacts.
- Connectors can **verify** admission but **cannot mint** it (asymmetric keys). Queue-it's shared-HMAC model lets any connector host forge admissions (doc 10 §6).
- A compromised connector host can, at worst, mint *session cookies for its own integration* (HMAC key scoped per integration, with a `kid` so it can be revoked).

## 2. Threat model (STRIDE-oriented)

| Threat | Example | Mitigation |
|---|---|---|
| **Spoofing / forging admission** | Crafting `flowgate_token` | Ed25519 signature; `alg`/`typ` allowlist; `kid` lookup in pinned JWKS; `rid` must match the protected room; short `exp` |
| **Tampering with ticket position** | Editing `k` to jump ahead | Ticket is signed; the server re-checks `k`, `qid` and cohort membership against Redis at redeem |
| **Draw harvesting** | Bots enqueue many times during the pre-queue, keep the best `k`, and sell it before T0 | `k` is **encrypted until T0** (commit-reveal). Identity-required rooms allow one draw per account. PoW cost on each attempt. |
| **Forged or poisoned room state** | CDN cache poisoning, or a forged θ that triggers a redeem stampede | `/state` is a **mandatory Ed25519 JWS** verified by the SPA. Cache key is the path only. Server-side redeem re-check plus the redeem bucket, so a forged θ cannot cause over-admission anyway. |
| **Replay / sharing** | Reusing an admission token or sharing a session cookie | Admission `exp` ≤ 120 s. **Single-use `jti` consumed server-side** at first use (anonymous on-sale rooms). **Identity binding** (`idh` checked against the logged-in user). Optional IP-prefix binding. Max redirects per qid. `Referrer-Policy: no-referrer` on the target. Cancel after purchase. **Limitation:** in anonymous rooms, a session cookie copied to another device stays valid for its session; only identity binding fully prevents this. |
| **Queue skipping** | Going straight to the target URL | Server or edge connector (never JS-only for on-sales); every protected route is covered by triggers (verified with a route-coverage test) |
| **Bots / scalping** | Mass enqueue, many identities | PoW (adaptive), Turnstile/CAPTCHA, identity required for hot rooms (KYC'd accounts if available), per-IP/ASN/datacenter rules, randomized pre-queue (removes timing advantage), abuse analytics |
| **Sybil identities** | Farms of Tazkarti accounts | Out of FlowGate's scope but central: account-creation controls (phone/ID verification) in Tazkarti Auth. 🔶 policy decision. |
| **DoS on the data plane** | Floods on enqueue or redeem | CDN/WAF in front; PoW gate before any Redis write; per-IP token buckets at the edge; enqueue is idempotent per identity; cells isolate rooms |
| **Info disclosure** | PII in tokens | Only hashes (`idh`, `iph`), peppered with HMAC; no PII in Redis; archives in PostgreSQL protected by row-level access; logs scrubbed |
| **Open redirect** | `t=` parameter abused | The target is a **signed target reference** created by the connector. It is carried in the ticket and the admission token, and **always re-checked against the room's allowlist at redeem**, never a raw URL. Queue-it uses `TargetUrlValidationRegex`. |
| **Deep-link hijack** | A malicious app registers the custom scheme | Rev 3 (ADR-0016): native queue screens keep the admission token inside the app, so no deep link is used. If one is ever added: verified Android App Links / iOS Universal Links only |
| **Fake or modified mobile app** | A scripted client imitates the native app to skip PoW | App attestation (Play Integrity / App Attest, D19), login for hot rooms, same per-identity limits as web |
| **Elevation (admin)** | Unauthorized outflow change | SSO + MFA, RBAC, approval for destructive actions (optional two-person rule for "admit all"), full audit log |
| **Clickjacking / XSS on the queue page** | Layout/template injection (ADR-0018) | Strict CSP (`script-src 'self'`); layouts are data, not code. HTML templates are sanitized server-side (tag/attribute allowlist, no scripts, iframes, forms or inline handlers), with CSS scoped under `.fg-custom` and `url()` limited to the assets origin. Markdown is rendered to React elements, never raw HTML. Uploaded images are re-encoded and SVGs sanitized. No customer JavaScript (unlike Queue-it). Four-eyes approval for HTML templates. The preview `postMessage` accepts only the admin origin. `frame-ancestors` allows only the admin origin, in preview mode only. |
| **Timing attacks** | MAC comparison | Constant-time comparisons everywhere (Queue-it's connectors do not use them, CONFIRMED-CODE) |

## 3. Cryptography

| Artefact | Algorithm | Key location | Rotation |
|---|---|---|---|
| Queue ticket | Ed25519 (JWS) | Front API (from KMS at boot, kept in memory) | Every 90 days. Overlap: verify old+new, sign new. |
| Admission token | Ed25519 (JWS), a separate key purpose | Front API | Every 30–90 days. JWKS has the next key published ≥ 24 h ahead. |
| Config snapshots | Ed25519 | Publisher | Yearly or on compromise |
| PoW challenge | Ed25519 or HMAC (stateless) | Front API | Daily |
| Session cookie | HMAC-SHA256 with `kid` | Connector (per integration) | 90 days; old `kid` accepted for one session validity |
| Identity/IP hashes | HMAC-SHA256 with a pepper | Front API + connector (for the `idh` check) | Rarely (rotation forces re-queue matching) |

**Random sources:** `qid` (128-bit) and the cohort key `k` both come from a CSPRNG.

## 4. Bot and abuse defence layers

1. **Edge:** WAF, rate limits, IP reputation (CDN).
2. **Access rules:** IP, CIDR, ASN, country, user agent, header → block, challenge or bypass (staff). Evaluated in the Front API from the config snapshot. Queue-it allows ≤100 such rules.
3. **Proof-of-Work, as a cost and rate limiter, not a bot detector:**
   - The PoW is **memory-hard** (scrypt or Argon2id with small parameters). With SHA-256 leading zeros, GPUs and ASICs get a 10³–10⁴× advantage over phones; a memory-hard function narrows that gap.
   - The challenge is bound to the client's IP prefix. Default difficulty takes about 0.5–2 s on a mid-range phone.
   - `d` adapts to the IP or ASN reputation and to room pressure.
   - It is stateless, single-use and expiring. Replay is prevented by `SET NX flowgate:{R}:pow:{nonce}` (on the room instance) with a TTL.
   - Challenge parameters change per event, as Queue-it does (R4), so bots cannot replay pre-solved payloads.
4. **CAPTCHA/Turnstile:** per-room policy (off, or **risk-based**).
   - Never called on every enqueue at burst rate.
   - The `siteverify` call has a 1 s timeout and a per-room fail policy (risk-score fallback).
5. **Identity:**
   - Optional or required Tazkarti login, giving one place per account (deterministic `qid = HMAC(roomSecret, R‖idh)` and `HSETNX flowgate:{R}:q:{qid}`).
   - Invite-only rooms use signed **enqueue tokens** issued by Tazkarti (e.g. for season-ticket holders). This is equivalent to Queue-it's QT1 but uses a JWS rather than AES-CBC + a plain SHA-256.
6. **Behavioural analytics:** tickets per IP/ASN, fast re-entries, solve-time outliers, and redeem-without-poll patterns. The operator can block or bulk-cancel.

## 5. Client-side vs server-side responsibilities

| Concern | Client (queue page / browser) | Server (Front API / connector) |
|---|---|---|
| Position and eligibility | Displays and pre-checks `k ≤ θ` (UX only) | **Authoritative** re-check at redeem |
| Session | Holds the cookie | Validates the MAC and expiry; extends it |
| Bot challenge | Solves PoW or CAPTCHA | Verifies; enforces single use |
| Identity | Sends the Tazkarti JWT | Verifies the JWT (JWKS); dedupes |
| Integrity | None trusted | Everything is signed or verified server-side |

## 6. Privacy and compliance notes
- Data minimization: no names, emails or phone numbers in FlowGate. Identity is an HMAC hash.
- Retention: Redis items expire 24 h after the room ends. Archives are kept for 90 days (🔶 for disputes), then aggregated.
- Cookies: essential/functional (waiting-room operation). Confirm with Tazkarti legal under Egypt's Personal Data Protection Law (Law 151/2020).
