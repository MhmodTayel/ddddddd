import type {
  ApiErrorCode,
  ChallengeResponse,
  EnqueueRequest,
  EnqueueResponse,
  RedeemResponse,
  RoomInfo,
  RoomStateDoc,
  TicketClaims,
  TicketStatusResponse,
} from "@flowgate/protocol";

/** `GET /v1/rooms/{rid}/info` (the contract's type, re-exported for the page). */
export type { RoomInfo };

export type Bilingual = { en: string; ar: string };

/** A ticket as the page holds it: the compact JWS plus its decoded claims. */
export interface QueueTicket {
  jws: string;
  claims: TicketClaims;
}

export type EnqueueResult = EnqueueResponse & { claims: TicketClaims };

export class QueueApiError extends Error {
  constructor(
    public readonly code: ApiErrorCode | "NETWORK",
    message: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "QueueApiError";
  }
}

export interface SubscribeHandlers {
  onState(state: RoomStateDoc): void;
  onError(error: unknown, consecutiveFailures: number): void;
  /**
   * Seconds until the visitor's turn per the latest accepted state (null/absent = unknown). Review H16:
   * the poller polls at `min(pollAfterSec, max(1, etaSec / 2))`.
   */
  etaSec?(state: RoomStateDoc): number | null;
}
export type Unsubscribe = () => void;

/** The only surface the UI uses to talk to a room (real Front API or the mock). */
export interface QueueClient {
  getRoomInfo(rid: string): Promise<RoomInfo>;
  getState(rid: string, signal?: AbortSignal): Promise<RoomStateDoc>;
  /** Fetch the published layout document for `RoomStateDoc.layoutRef` (untrusted JSON). */
  getLayout(layoutRef: string, signal?: AbortSignal): Promise<unknown>;
  challenge(rid: string): Promise<ChallengeResponse>;
  /**
   * Solve the scrypt PoW (real client: in a Web Worker, so the main thread stays responsive).
   * `onProgress` receives 0..100 (a probability estimate: the number of tries is random).
   */
  solveChallenge(challenge: ChallengeResponse, onProgress?: (pct: number) => void): Promise<string>;
  /** `GET /v1/rooms/{rid}/tickets/{qid}`: the server's booking deadline (`eligibleUntil`). */
  getTicketStatus(rid: string, ticket: QueueTicket): Promise<TicketStatusResponse>;
  enqueue(rid: string, req: EnqueueRequest): Promise<EnqueueResult>;
  /**
   * Resolve the visitor's sort key `k`: FIFO tickets carry it, cohort tickets need `ke`
   * decrypted with `state.revealKey` (null before T0).
   */
  resolveSortKey(ticket: QueueTicket, state: RoomStateDoc): Promise<number | null>;
  redeem(rid: string, ticket: QueueTicket): Promise<RedeemResponse>;
  cancel(rid: string, ticket: QueueTicket): Promise<void>;
  /** Poll `getState` honouring `pollAfterSec` with jitter. */
  subscribe(rid: string, handlers: SubscribeHandlers): Unsubscribe;
}
