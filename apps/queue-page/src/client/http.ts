import {
  type ApiError,
  type ChallengeClaims,
  type ChallengeResponse,
  type EnqueueRequest,
  type FlowGateKeyUse,
  HEADERS,
  JWS_TYP,
  parseJws,
  type RedeemResponse,
  type RoomStateDoc,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import { getHandoff } from "./identity.ts";
import { startPolling } from "./poller.ts";
import { solveInWorker } from "./pow-client.ts";
import {
  type EnqueueResult,
  QueueApiError,
  type QueueClient,
  type QueueTicket,
  type RoomInfo,
  type SubscribeHandlers,
  type Unsubscribe,
} from "./types.ts";

/** Browser crypto lives in its own lazy chunk (scrypt PoW + WebCrypto): not on the first screen. */
const web = () => import("@flowgate/protocol/web");

interface Jwks {
  keys: { kty: "OKP"; crv: "Ed25519"; x: string; kid?: string; fg_use?: FlowGateKeyUse }[];
}

/**
 * Real client against the Front API (doc 40 §4). Written against the contract but NOT yet
 * exercised end-to-end (needs the Front API, wave 3). Crypto comes from `@flowgate/protocol/web`.
 */
export class HttpQueueClient implements QueueClient {
  private keys: Promise<Map<string, CryptoKey>> | null = null;
  /** When the JWKS was last refetched for an unknown `kid` (at most once a minute, F10). */
  private lastKidRefresh = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly assetsUrl: string = baseUrl,
  ) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchOrThrow(this.baseUrl + path, {
      ...init,
      headers: { "content-type": "application/json", ...init?.headers },
    });
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  private async fetchOrThrow(url: string, init?: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (e) {
      throw new QueueApiError("NETWORK", e instanceof Error ? e.message : "network error");
    }
    if (!res.ok) throw await toApiError(res);
    return res;
  }

  /** JWKS (doc 40 §4), imported once. A failed fetch is retried on the next call. */
  private stateKeys(): Promise<Map<string, CryptoKey>> {
    this.keys ??= (async () => {
      const { importStateKey, keysForUse } = await web();
      const res = await this.fetchOrThrow(`${this.baseUrl}/.well-known/flowgate-jwks.json`);
      const jwks = (await res.json()) as Jwks;
      const map = new Map<string, CryptoKey>();
      // Review H13: only keys whose purpose is "state" may verify a state doc (all keys if the
      // JWKS is a legacy one without `fg_use`).
      const sel = keysForUse(jwks.keys, "state");
      if (sel.legacy)
        console.warn("flowgate: JWKS has no fg_use; accepting every key for state docs");
      for (const jwk of sel.keys) map.set(jwk.kid ?? "", await importStateKey(jwk));
      return map;
    })().catch((e) => {
      this.keys = null;
      throw e;
    });
    return this.keys;
  }

  getRoomInfo(rid: string): Promise<RoomInfo> {
    return this.request<RoomInfo>(`/v1/rooms/${enc(rid)}/info`);
  }

  async getState(rid: string, signal?: AbortSignal): Promise<RoomStateDoc> {
    const res = await this.fetchOrThrow(`${this.baseUrl}/v1/rooms/${enc(rid)}/state`, { signal });
    const token = (await res.text()).trim();
    const { verifyState } = await web();
    let keys = await this.stateKeys();
    // A state key rotated while the page is open: refetch the JWKS once (rate-limited) instead of
    // failing every poll until reload (runbook finding F10).
    const kid = parseJws(token, [JWS_TYP.state]).header.kid;
    if (!keys.has(kid) && Date.now() - this.lastKidRefresh > 60_000) {
      this.lastKidRefresh = Date.now();
      this.keys = null;
      keys = await this.stateKeys();
    }
    return verifyState(token, keys);
  }

  async getLayout(layoutRef: string, signal?: AbortSignal): Promise<unknown> {
    // layoutRef = "{layoutId}@{version}"; object path layouts/{layoutId}/{version}.json (ADR-0018).
    // Published layouts are immutable, so the CDN caches them forever.
    const m = /^([A-Za-z0-9_-]{1,64})@(\d{1,9})$/.exec(layoutRef);
    if (!m) throw new QueueApiError("BAD_REQUEST", "bad layoutRef");
    const url = `${this.assetsUrl}/layouts/${m[1]}/${m[2]}.json`;
    const res = await this.fetchOrThrow(url, { signal });
    return res.json();
  }

  challenge(rid: string): Promise<ChallengeResponse> {
    return this.request(`/v1/rooms/${enc(rid)}/challenge`, {
      method: "POST",
      body: "{}",
      headers: identityHeaders(rid),
    });
  }

  async solveChallenge(
    challenge: ChallengeResponse,
    onProgress?: (pct: number) => void,
  ): Promise<string> {
    const claims = parseJws<ChallengeClaims>(challenge.challenge, [JWS_TYP.challenge]).payload;
    return solveInWorker(claims.nonce, claims.diff, onProgress);
  }

  getTicketStatus(rid: string, ticket: QueueTicket): Promise<TicketStatusResponse> {
    return this.request(`/v1/rooms/${enc(rid)}/tickets/${enc(ticket.claims.qid)}`, {
      headers: { "x-flowgate-ticket": ticket.jws },
    });
  }

  async enqueue(rid: string, req: EnqueueRequest): Promise<EnqueueResult> {
    const res = await this.request<Omit<EnqueueResult, "claims">>(`/v1/rooms/${enc(rid)}/enqueue`, {
      method: "POST",
      body: JSON.stringify(req),
      headers: identityHeaders(rid),
    });
    const { verifyTicketLocal } = await web();
    return { ...res, claims: verifyTicketLocal(res.ticket) };
  }

  async resolveSortKey(ticket: QueueTicket, state: RoomStateDoc): Promise<number | null> {
    if (typeof ticket.claims.k === "number") return ticket.claims.k;
    if (!ticket.claims.ke || !state.revealKey) return null;
    const { decryptKey } = await web();
    return decryptKey(ticket.claims.ke, state.revealKey);
  }

  redeem(rid: string, ticket: QueueTicket): Promise<RedeemResponse> {
    return this.request(`/v1/rooms/${enc(rid)}/redeem`, {
      method: "POST",
      body: JSON.stringify({ ticket: ticket.jws }),
    });
  }

  async cancel(rid: string, ticket: QueueTicket): Promise<void> {
    await this.request(`/v1/rooms/${enc(rid)}/tickets/${enc(ticket.claims.qid)}/cancel`, {
      method: "POST",
      headers: { "x-flowgate-ticket": ticket.jws },
    });
  }

  subscribe(rid: string, handlers: SubscribeHandlers): Unsubscribe {
    return startPolling({ fetchState: (signal) => this.getState(rid, signal) }, handlers);
  }
}

const enc = encodeURIComponent;

/** `x-flowgate-identity` (wave 7 web login hand-off) when the visitor arrived with one. */
function identityHeaders(rid: string): Record<string, string> {
  const token = getHandoff(rid);
  return token ? { [HEADERS.identity]: token } : {};
}

async function toApiError(res: Response): Promise<QueueApiError> {
  let body: Partial<ApiError> = {};
  try {
    body = (await res.json()) as Partial<ApiError>;
  } catch {
    // not JSON
  }
  const retry = Number(res.headers.get("retry-after"));
  return new QueueApiError(
    body.code ?? "INTERNAL",
    body.message ?? `HTTP ${res.status}`,
    Number.isFinite(retry) && retry > 0 ? retry : body.retryAfterSec,
  );
}
