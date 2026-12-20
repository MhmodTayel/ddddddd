import type {
  ApiErrorCode,
  ChallengeResponse,
  EnqueueRequest,
  EnqueueResponse,
  RedeemResponse,
  RoomStateDoc,
  TicketClaims,
} from "@flowgate/protocol";

export type Bilingual = { en: string; ar: string };

/**
 * Static room presentation data (event title, venue, booking window).
 * NOTE: not part of the architect's contract yet: `RoomStateDoc` carries no event metadata.
 * Reported as a contract gap; real source is a `GET /v1/rooms/{rid}/info` (proposed).
 */
export interface RoomInfo {
  title: Bilingual;
  venue: Bilingual;
  /** Booking window after admission, seconds (room policy). */
  bookingWindowSec: number;
}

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
}
export type Unsubscribe = () => void;

/** The only surface the UI uses to talk to a room (real Front API or the mock). */
export interface QueueClient {
  getRoomInfo(rid: string): Promise<RoomInfo>;
  getState(rid: string, signal?: AbortSignal): Promise<RoomStateDoc>;
  /** Fetch the published layout document for `RoomStateDoc.layoutRef` (untrusted JSON). */
  getLayout(layoutRef: string, signal?: AbortSignal): Promise<unknown>;
  challenge(rid: string): Promise<ChallengeResponse>;
  /** Solve the scrypt PoW (real client: `solvePow` from `@flowgate/protocol/web`). */
  solveChallenge(challenge: ChallengeResponse): Promise<string>;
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
