import {
  acceptState,
  backoffDelayMs,
  type ChallengeClaims,
  type ChallengeRequest,
  type ChallengeResponse,
  type EnqueueRequest,
  type EnqueueResponse,
  HEADERS,
  JWS_TYP,
  nextPollDelayMs,
  parseJws,
  type RedeemResponse,
  type RoomInfo,
  type RoomStateDoc,
  type StateWatermark,
  solvePow,
  type TicketClaims,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import { FlowGateError, isTransient } from "./errors.ts";
import { importJwks, type Jwks, type KeyMap, verifyStateJws } from "./jws.ts";
import { evaluateQueue, type QueueStatus, resolveSortKey } from "./status.ts";
import type { AttestationProvider, PowSolver, SecureStorage, StoredTicket } from "./types.ts";

export interface FlowGateClientOptions {
  /** Front API origin, e.g. `https://queue.tazkarti.com` (no trailing slash needed). */
  baseUrl: string;
  storage: SecureStorage;
  fetch?: typeof fetch;
  /** Optional D19 attestation: lowers the PoW difficulty for genuine apps. */
  attestation?: AttestationProvider;
  /** Run PoW off the UI thread (default: synchronous in-process, fine for tests and servers). */
  powSolver?: PowSolver;
  now?: () => number;
  random?: () => number;
  /** Injectable for tests; must reject with the signal's reason when aborted. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Transient-error retries inside one call (join, redeem). Default 4. */
  maxRetries?: number;
}

export interface JoinOptions {
  /** The protected URL the visitor wanted (re-checked against the room allowlist at redeem). */
  target: string;
  /** The Tazkarti user JWT; required by rooms with identityPolicy "required" (D6). */
  bearer?: string;
  locale?: "ar" | "en";
  /** Reuse a stored ticket if there is a valid one (default true). */
  resume?: boolean;
}

export interface JoinResult {
  ticket: StoredTicket;
  claims: TicketClaims;
  phase: EnqueueResponse["phase"];
  /** The server returned an existing place (or we restored one): "welcome back". */
  existing: boolean;
}

export interface StatusUpdate {
  status: QueueStatus;
  state: RoomStateDoc;
}

export interface WaitOptions {
  signal?: AbortSignal;
  onUpdate?: (u: StatusUpdate) => void;
  onError?: (e: unknown, consecutiveFailures: number) => void;
}

const ticketKey = (rid: string) => `flowgate.ticket.${rid}`;
const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new FlowGateError("ABORTED", "aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new FlowGateError("ABORTED", "aborted"));
      },
      { once: true },
    );
  });

/**
 * The complete native protocol of ADR-0016 against the Front API. Methods map 1:1 to steps of
 * docs/queue-it-research/mobile-guide.md; port them to Swift/Kotlin using the test vectors.
 */
export class FlowGateClient {
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly retries: number;
  private keys: Promise<KeyMap> | null = null;
  private watermarks = new Map<string, StateWatermark>();
  private lastState = new Map<string, RoomStateDoc>();

  constructor(private readonly o: FlowGateClientOptions) {
    this.base = o.baseUrl.replace(/\/+$/, "");
    this.fetchFn = o.fetch ?? ((...a) => globalThis.fetch(...a));
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.sleep = o.sleep ?? defaultSleep;
    this.retries = o.maxRetries ?? 4;
  }

  // ---------- HTTP ----------
  private async http(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(this.base + path, {
        method: init.method ?? "GET",
        headers: {
          [HEADERS.client]: "native",
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          ...init.headers,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal,
      });
    } catch (e) {
      if (init.signal?.aborted) throw new FlowGateError("ABORTED", "aborted");
      throw new FlowGateError("NETWORK", e instanceof Error ? e.message : "network error");
    }
    if (res.ok) return res;
    let body: { code?: string; title?: string; retryAfterSec?: number } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      // not JSON
    }
    const header = Number(res.headers.get("retry-after"));
    throw new FlowGateError(
      (body.code ?? "INTERNAL") as FlowGateError["code"],
      body.title ?? `HTTP ${res.status}`,
      res.status,
      Number.isFinite(header) && header > 0 ? header : body.retryAfterSec,
    );
  }

  /** Retries transient failures (honouring Retry-After) with backoff and jitter. */
  private async withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (!isTransient(e) || attempt > this.retries) throw e;
        const hinted = (e as FlowGateError).retryAfterSec;
        const ms = hinted
          ? hinted * 1000 * (1 + 0.2 * this.random())
          : backoffDelayMs(attempt, this.random);
        await this.sleep(ms, signal);
      }
    }
  }

  // ---------- keys ----------
  /** JWKS (state, ticket and admission keys share one namespace). Imported once; refetched on unknown kid. */
  private async keyMap(refresh = false): Promise<KeyMap> {
    if (refresh) this.keys = null;
    this.keys ??= (async () => {
      const res = await this.http("/.well-known/flowgate-jwks.json");
      return importJwks((await res.json()) as Jwks);
    })().catch((e) => {
      this.keys = null;
      throw e;
    });
    return this.keys;
  }

  /** Verifies with the cached keys; one JWKS refresh on `unknown_kid` (key rotation) before giving up. */
  private async verifyWithRefresh<T>(verify: (keys: KeyMap) => Promise<T>): Promise<T> {
    try {
      return await verify(await this.keyMap());
    } catch (e) {
      if ((e as { code?: string }).code === "unknown_kid") return verify(await this.keyMap(true));
      throw new FlowGateError("BAD_SIGNATURE", e instanceof Error ? e.message : "bad signature");
    }
  }

  // ---------- room ----------
  async getRoomInfo(rid: string): Promise<RoomInfo> {
    return (await (await this.http(`/v1/rooms/${enc(rid)}/info`)).json()) as RoomInfo;
  }

  /** Signed state from the CDN-cached endpoint, verified. A state with a lower `v` than one already seen is ignored (H5 rule, see `acceptState`). */
  async fetchState(rid: string, signal?: AbortSignal): Promise<RoomStateDoc> {
    const res = await this.http(`/v1/rooms/${enc(rid)}/state`, { signal });
    const token = (await res.text()).trim();
    const state = await this.verifyWithRefresh((k) => verifyStateJws(token, k, this.nowSec()));
    if (state.rid !== rid) throw new FlowGateError("BAD_RESPONSE", "state is for another room");
    // Review H5: drop a lower `v` unless it was issued after the newest doc seen (DR restore).
    const last = this.lastState.get(rid);
    const verdict = acceptState(this.watermarks.get(rid) ?? null, state);
    if (!verdict.accept && last) return last; // a stale CDN edge must not move us backwards
    this.watermarks.set(rid, verdict.watermark);
    this.lastState.set(rid, state);
    return state;
  }

  private nowSec = () => Math.floor(this.now() / 1000);

  /**
   * Reads the ticket's claims (typ/alg allowlisted, not expired). The signature is NOT checked here:
   * ticket keys are server-side secrets and are not published in the JWKS; the server verifies the
   * ticket on every redeem/status call (same as the web page). `k`/`ke` only affect the UI.
   */
  private readTicket(jws: string): TicketClaims {
    const claims = parseJws<TicketClaims>(jws, [JWS_TYP.ticket]).payload;
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= this.now()) {
      throw new FlowGateError("INVALID_TICKET", "ticket expired");
    }
    return claims;
  }

  // ---------- join ----------
  async restore(rid: string): Promise<StoredTicket | null> {
    const raw = await this.o.storage.get(ticketKey(rid));
    if (!raw) return null;
    try {
      const t = JSON.parse(raw) as StoredTicket;
      const claims = this.readTicket(t.jws);
      if (claims.rid !== rid) throw new Error("rid mismatch");
      return t;
    } catch {
      // Expired or garbled: forget it and join afresh.
      await this.o.storage.remove(ticketKey(rid));
      return null;
    }
  }

  /** Challenge (+ optional attestation) → PoW → enqueue. Persists the ticket in secure storage. */
  async join(rid: string, opts: JoinOptions, signal?: AbortSignal): Promise<JoinResult> {
    if (opts.resume !== false) {
      const stored = await this.restore(rid);
      if (stored) {
        const claims = this.readTicket(stored.jws);
        return { ticket: stored, claims, phase: claims.ph, existing: true };
      }
    }
    const idempotencyKey = globalThis.crypto.randomUUID();
    let attempt: { challenge: string; solution: string } | null = null;
    for (let fresh = 0; ; fresh++) {
      attempt ??= await this.solveNewChallenge(rid, signal);
      const req: EnqueueRequest = {
        challenge: attempt.challenge,
        solution: attempt.solution,
        target: opts.target,
        idempotencyKey,
        ...(opts.locale ? { locale: opts.locale } : {}),
      };
      try {
        // Same challenge + key on retry: the qid is deterministic, so a lost reply cannot double-queue.
        const res = await this.withRetry(
          () =>
            this.http(`/v1/rooms/${enc(rid)}/enqueue`, {
              method: "POST",
              body: req,
              headers: opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {},
              signal,
            }),
          signal,
        );
        const body = (await res.json()) as EnqueueResponse;
        const claims = this.readTicket(body.ticket);
        const ticket: StoredTicket = {
          jws: body.ticket,
          qid: body.qid,
          exp: claims.exp,
          initialAhead: null,
        };
        await this.o.storage.set(ticketKey(rid), JSON.stringify(ticket));
        return { ticket, claims, phase: body.phase, existing: body.existing };
      } catch (e) {
        // An expired or rejected challenge is replaced (once or twice); everything else is the caller's.
        if (e instanceof FlowGateError && e.code === "CHALLENGE_FAILED" && fresh < 2) {
          attempt = null;
          continue;
        }
        throw e;
      }
    }
  }

  private async solveNewChallenge(rid: string, signal?: AbortSignal) {
    const body = await this.attestationBody(rid);
    const res = await this.withRetry(
      () => this.http(`/v1/rooms/${enc(rid)}/challenge`, { method: "POST", body, signal }),
      signal,
    );
    const { challenge } = (await res.json()) as ChallengeResponse;
    const claims = parseJws<ChallengeClaims>(challenge, [JWS_TYP.challenge]).payload;
    const solve = this.o.powSolver ?? ((n, d) => solvePow(n, d));
    return { challenge, solution: await solve(claims.nonce, claims.diff) };
  }

  /** `{}` without a provider (or when it fails): attestation is best-effort by design. */
  private async attestationBody(rid: string): Promise<ChallengeRequest> {
    const provider = this.o.attestation;
    if (!provider) return {};
    try {
      const { nonce } = await this.getAttestNonce(rid);
      const attestation = await provider({ rid, nonce });
      return attestation ? { attestation } : {};
    } catch {
      return {};
    }
  }

  /** `GET /v1/attest/nonce[?rid=]` – the request-binding nonce (omit `rid` for iOS key registration). */
  async getAttestNonce(rid?: string): Promise<{ nonce: string; expiresInSec: number }> {
    const q = rid ? `?rid=${enc(rid)}` : "";
    return (await (await this.http(`/v1/attest/nonce${q}`)).json()) as {
      nonce: string;
      expiresInSec: number;
    };
  }

  /**
   * iOS, once per app install: attest a fresh App Attest key. `attest(challenge)` must call
   * `DCAppAttestService.attestKey(keyId, clientDataHash: SHA256(UTF8(challenge)))` and return the
   * base64 attestation object. Resolves true when the server stored the key (or already had it).
   */
  async registerIosKey(
    keyId: string,
    attest: (challenge: string) => Promise<string>,
  ): Promise<boolean> {
    const { nonce } = await this.getAttestNonce();
    const attestation = await attest(nonce);
    try {
      await this.http("/v1/attest/ios/register", {
        method: "POST",
        body: { keyId, attestation, challenge: nonce },
      });
      return true;
    } catch (e) {
      if (e instanceof FlowGateError && e.code === "ALREADY_USED") return true;
      throw e;
    }
  }

  // ---------- wait ----------
  /** One evaluation: fetch state, resolve the sort key, derive what to show. */
  async poll(rid: string, ticket: StoredTicket, signal?: AbortSignal): Promise<StatusUpdate> {
    const state = await this.fetchState(rid, signal);
    const claims = this.readTicket(ticket.jws);
    const k = await resolveSortKey(claims, state);
    const status = evaluateQueue({ ticketExp: ticket.exp, k, state, nowMs: this.now() });
    return { status, state };
  }

  /**
   * Polls at the server-directed interval (`pollAfterSec`, ±20 % jitter; exponential backoff on
   * errors) until the visitor is eligible or the queue is over. Resolves with the final status.
   */
  async waitForTurn(
    rid: string,
    ticket: StoredTicket,
    opts: WaitOptions = {},
  ): Promise<QueueStatus> {
    let failures = 0;
    for (;;) {
      let delay: number;
      try {
        const u = await this.poll(rid, ticket, opts.signal);
        failures = 0;
        opts.onUpdate?.(u);
        if (
          u.status.kind === "eligible" ||
          u.status.kind === "ended" ||
          u.status.kind === "expired"
        ) {
          return u.status;
        }
        const etaSec = u.status.kind === "waiting" ? u.status.etaSec : null;
        delay = nextPollDelayMs(u.state.pollAfterSec, this.random, etaSec); // H16
      } catch (e) {
        if (e instanceof FlowGateError && e.code === "ABORTED") throw e;
        if (!isTransient(e) && !(e instanceof FlowGateError && e.code === "BAD_SIGNATURE")) throw e;
        failures += 1;
        opts.onError?.(e, failures);
        delay = backoffDelayMs(failures, this.random);
      }
      await this.sleep(delay, opts.signal);
    }
  }

  /**
   * `GET …/tickets/{qid}`: the server's booking deadline (`eligibleUntil`, Redis time, epoch ms).
   * Call once when you become eligible (limited to 1 per 30 s per ticket); on failure fall back to
   * "first eligible poll + RoomInfo.bookingWindowSec".
   */
  async getTicketStatus(
    rid: string,
    ticket: StoredTicket,
    signal?: AbortSignal,
  ): Promise<TicketStatusResponse> {
    const res = await this.http(`/v1/rooms/${enc(rid)}/tickets/${enc(ticket.qid)}`, {
      headers: { [HEADERS.ticket]: ticket.jws },
      signal,
    });
    return (await res.json()) as TicketStatusResponse;
  }

  // ---------- redeem ----------
  /**
   * `POST redeem`. Retries 425 RATE_LIMITED (redeem bucket) and transient errors; throws
   * NOT_YET_ELIGIBLE / ELIGIBILITY_EXPIRED / etc. to the caller. Use the result with
   * `admissionHeaders(token)` on the retry of the protected request (the token lives ≤ 120 s).
   */
  async redeem(rid: string, ticket: StoredTicket, signal?: AbortSignal): Promise<RedeemResponse> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await this.withRetry(
          () =>
            this.http(`/v1/rooms/${enc(rid)}/redeem`, {
              method: "POST",
              body: { ticket: ticket.jws },
              signal,
            }),
          signal,
        );
        return (await res.json()) as RedeemResponse;
      } catch (e) {
        if (!(e instanceof FlowGateError) || e.code !== "RATE_LIMITED" || attempt > 20) throw e;
        await this.sleep((e.retryAfterSec ?? 1) * 1000 * (1 + 0.2 * this.random()), signal);
      }
    }
  }

  /** Drops the stored ticket (after the session token was obtained, or when the visitor leaves). */
  async forget(rid: string): Promise<void> {
    await this.o.storage.remove(ticketKey(rid));
  }

  /** `POST …/cancel`: leaves the queue and forgets the ticket. */
  async leave(rid: string, ticket: StoredTicket): Promise<void> {
    try {
      await this.http(`/v1/rooms/${enc(rid)}/tickets/${enc(ticket.qid)}/cancel`, {
        method: "POST",
        headers: { [HEADERS.ticket]: ticket.jws },
      });
    } finally {
      await this.forget(rid);
    }
  }

  /**
   * Convenience for the whole queue: join (or resume) → wait → redeem. Returns the admission to put
   * on the retried API call. The ticket stays stored until `forget(rid)` so a failed retry can redeem again.
   */
  async admit(
    rid: string,
    opts: JoinOptions & WaitOptions,
  ): Promise<{ admission: RedeemResponse; ticket: StoredTicket }> {
    const { ticket } = await this.join(rid, opts, opts.signal);
    const final = await this.waitForTurn(rid, ticket, opts);
    if (final.kind === "ended") throw new FlowGateError("ROOM_ENDED", "the queue has ended");
    if (final.kind === "expired") {
      await this.forget(rid);
      throw new FlowGateError("ELIGIBILITY_EXPIRED", "the ticket expired");
    }
    return { admission: await this.redeem(rid, ticket, opts.signal), ticket };
  }
}

const enc = encodeURIComponent;
