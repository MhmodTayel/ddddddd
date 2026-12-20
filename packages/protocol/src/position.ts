import { COHORT_SPACE, FIFO_BASE, type QueuePosition, type RoomStateDoc } from "./contract.ts";

/**
 * Client-side position (doc 40 §3.4). `k` is the visitor's sort key: known for FIFO tickets,
 * decrypted from `ke` with `state.revealKey` for cohort tickets (null before T0).
 */
export function computePosition(k: number | null, state: RoomStateDoc): QueuePosition {
  if (state.phase === "pre" || k === null) {
    return { eligible: false, usersAhead: null, etaSec: null };
  }
  if (k <= state.theta) return { eligible: true, usersAhead: 0, etaSec: 0 };

  let ahead: number;
  if (k < FIFO_BASE) {
    ahead = Math.max(0, Math.floor((k / COHORT_SPACE) * state.cohortN) - state.admittedCohort);
  } else {
    const seq = k - FIFO_BASE;
    ahead =
      Math.max(0, state.cohortN - state.admittedCohort) + Math.max(0, seq - 1 - state.admittedSeq);
  }
  if (state.usersAheadCap !== null) ahead = Math.min(ahead, state.usersAheadCap);
  const rate = state.rateObservedPerMin > 0 ? state.rateObservedPerMin : state.rateTargetPerMin;
  const etaSec = rate > 0 ? Math.ceil((ahead / rate) * 60) : null;
  return { eligible: false, usersAhead: ahead, etaSec };
}
