import type {
  ApiError,
  ChallengeResponse,
  EnqueueRequest,
  RedeemResponse,
  RoomStateDoc,
  TicketClaims,
} from "@flowgate/protocol";
import { startPolling } from "./poller.ts";
import {
  type EnqueueResult,
  type QueueClient,
  QueueApiError,
  type QueueTicket,
  type RoomInfo,
  type SubscribeHandlers,
  type Unsubscribe,
} from "./types.ts";

/**
 * Real client against the Front API (doc 40 §4). Not exercised yet: wave 2 adds
 * `@flowgate/protocol/web` (JWS verification, `ke` decryption, scrypt PoW). Until then every
 * place that needs crypto is a `TODO(wave2)` seam and this client MUST NOT be used in production.
 */
export class HttpQueueClient implements QueueClient {
  constructor(private readonly baseUrl: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        ...init,
        headers: { "content-type": "application/json", ...init?.headers },
      });
    } catch (e) {
      throw new QueueApiError("NETWORK", e instanceof Error ? e.message : "network error");
    }
    if (!res.ok) throw await toApiError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  getRoomInfo(rid: string): Promise<RoomInfo> {
    // TODO(contract): endpoint is not in doc 40 yet; proposed GET /v1/rooms/{rid}/info.
    return this.request<RoomInfo>(`/v1/rooms/${enc(rid)}/info`);
  }

  async getState(rid: string, signal?: AbortSignal): Promise<RoomStateDoc> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1/rooms/${enc(rid)}/state`, { signal });
    } catch (e) {
      throw new QueueApiError("NETWORK", e instanceof Error ? e.message : "network error");
    }
    if (!res.ok) throw await toApiError(res);
    const body = await res.text();
    // TODO(wave2): verify the Ed25519 JWS (typ flowgate-state+jws) with `@flowgate/protocol/web`
    // and the JWKS before trusting the payload. Today the payload is decoded WITHOUT verification.
    return decodeJwsPayload<RoomStateDoc>(body.trim());
  }

  challenge(rid: string): Promise<ChallengeResponse> {
    return this.request(`/v1/rooms/${enc(rid)}/challenge`, { method: "POST", body: "{}" });
  }

  solveChallenge(_challenge: ChallengeResponse): Promise<string> {
    // TODO(wave2): scrypt proof-of-work (POW_PARAMS) from `@flowgate/protocol/web`.
    return Promise.reject(new Error("TODO(wave2): PoW solver not available yet"));
  }

  async enqueue(rid: string, req: EnqueueRequest): Promise<EnqueueResult> {
    const res = await this.request<Omit<EnqueueResult, "claims">>(
      `/v1/rooms/${enc(rid)}/enqueue`,
      { method: "POST", body: JSON.stringify(req) },
    );
    // TODO(wave2): verify the ticket JWS before decoding its claims.
    return { ...res, claims: decodeJwsPayload<TicketClaims>(res.ticket) };
  }

  async resolveSortKey(ticket: QueueTicket, state: RoomStateDoc): Promise<number | null> {
    if (typeof ticket.claims.k === "number") return ticket.claims.k;
    if (!ticket.claims.ke || !state.revealKey) return null;
    // TODO(wave2): `decryptKe(ticket.claims.ke, state.revealKey)` from `@flowgate/protocol/web`
    // (AES-256-GCM via WebCrypto). Do not implement crypto here.
    return null;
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

/** Base64url JSON payload of a compact JWS. Does NOT verify anything. */
export function decodeJwsPayload<T>(jws: string): T {
  const part = jws.split(".")[1];
  if (!part) throw new QueueApiError("BAD_REQUEST", "malformed JWS");
  const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}
