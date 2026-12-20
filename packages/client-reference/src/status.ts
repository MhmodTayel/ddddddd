import { computePosition, type RoomStateDoc, type TicketClaims } from "@flowgate/protocol";
import { decryptKey } from "@flowgate/protocol/web";

/**
 * What the native screen shows. Derived exactly like the web queue page (`deriveViewModel`):
 * ended > expired > eligible > paused > prequeue > drawing/waiting.
 */
export type QueueStatus =
  | { kind: "ended" }
  | { kind: "expired" }
  | { kind: "eligible" }
  | { kind: "paused"; usersAhead: number | null }
  | { kind: "prequeue"; startsAtMs: number | null }
  | { kind: "drawing" }
  | { kind: "waiting"; usersAhead: number; etaSec: number | null; ratePerMin: number };

/** FIFO tickets carry `k`; cohort tickets carry `ke`, decryptable once the state publishes `revealKey`. */
export async function resolveSortKey(
  claims: Pick<TicketClaims, "k" | "ke">,
  state: Pick<RoomStateDoc, "revealKey">,
): Promise<number | null> {
  if (typeof claims.k === "number") return claims.k;
  if (!claims.ke || !state.revealKey) return null;
  return decryptKey(claims.ke, state.revealKey);
}

export function evaluateQueue(input: {
  ticketExp: number;
  k: number | null;
  state: RoomStateDoc;
  nowMs: number;
}): QueueStatus {
  const { ticketExp, k, state, nowMs } = input;
  if (state.phase === "post" || state.phase === "dormant") return { kind: "ended" };
  const position = k === null ? null : computePosition(k, state);
  const eligible = position?.eligible === true;
  if (!eligible && ticketExp * 1000 <= nowMs) return { kind: "expired" };
  if (eligible) return { kind: "eligible" };
  if (state.phase === "paused") return { kind: "paused", usersAhead: position?.usersAhead ?? null };
  if (state.phase === "pre" || state.phase === "idle") {
    const ms = state.startsAt ? Date.parse(state.startsAt) : Number.NaN;
    return { kind: "prequeue", startsAtMs: Number.isFinite(ms) ? ms : null };
  }
  if (position === null || position.usersAhead === null) return { kind: "drawing" };
  const ratePerMin =
    state.rateObservedPerMin > 0 ? state.rateObservedPerMin : state.rateTargetPerMin;
  return { kind: "waiting", usersAhead: position.usersAhead, etaSec: position.etaSec, ratePerMin };
}

/** Booking-window countdown helper: whole minutes, ≥ 1 unless 0 (same rounding as the page). */
export function etaMinutes(etaSec: number | null): number | null {
  if (etaSec === null) return null;
  if (etaSec <= 0) return 0;
  return Math.max(1, Math.round(etaSec / 60));
}
