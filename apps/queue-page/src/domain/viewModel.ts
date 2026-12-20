import {
  computePosition,
  type QueueUiState,
  type RoomStateDoc,
  type TicketClaims,
} from "@flowgate/protocol";

export type { QueueUiState };

export const DEFAULT_BOOKING_WINDOW_SEC = 600;

/** Flags that live only in the browser (the controller owns them and persists the useful ones). */
export interface LocalFlags {
  /** No ticket yet: "checking" = PoW running, "captcha" = Turnstile required, "invite" = waiting for the join gate. */
  joinStatus: "checking" | "captcha" | "invite";
  /** State polling or an API call keeps failing (fail closed: we cannot admit anyone). */
  offline: boolean;
  /** A fatal API error that is not a transient network error (e.g. BLOCKED_BY_RULE). */
  fatalError: string | null;
  /** The server answered ELIGIBILITY_EXPIRED on redeem. */
  eligibilityExpired: boolean;
  /** Client-side `now` (ms) at which this device first saw `eligible`, in server time. */
  eligibleAtMs: number | null;
  /**
   * The server's booking deadline (`TicketStatusResponse.eligibleUntil`), converted to the
   * page's server-aligned clock. `null` → fall back to `eligibleAtMs + bookingWindowSec`.
   */
  eligibleUntilMs: number | null;
  /** The booking window length (room policy), seconds. */
  bookingWindowSec: number;
  /** Largest `usersAhead` seen after the draw: the denominator of the progress ring. */
  initialAhead: number | null;
  /** The visitor left the queue. */
  cancelled: boolean;
  /** The API said ROOM_ENDED before the state document did. */
  ended: boolean;
}

export const DEFAULT_FLAGS: LocalFlags = {
  joinStatus: "checking",
  offline: false,
  fatalError: null,
  eligibilityExpired: false,
  eligibleAtMs: null,
  eligibleUntilMs: null,
  bookingWindowSec: DEFAULT_BOOKING_WINDOW_SEC,
  initialAhead: null,
  cancelled: false,
  ended: false,
};

export interface ViewModelInput {
  /** `null` while the visitor has no ticket (joining). */
  ticket: Pick<TicketClaims, "rid" | "qid" | "ph" | "exp"> | null;
  /** Sort key resolved by the client (FIFO: from the claims, cohort: decrypted `ke`). */
  k: number | null;
  /** Last verified room state, `null` before the first successful fetch. */
  state: RoomStateDoc | null;
  /** Server-aligned current time, epoch ms. */
  nowMs: number;
  flags: LocalFlags;
}

interface Base {
  /** Server-side admin message to show (AR/EN), if any. */
  message: { en: string; ar: string } | null;
}

export type QueueViewModel =
  | (Base & { kind: "challenge"; status: "checking" | "captcha" | "invite" })
  | (Base & { kind: "prequeue"; msUntilStart: number | null; startsAtMs: number | null })
  | (Base & { kind: "drawing" })
  | (Base & {
      kind: "waiting";
      usersAhead: number;
      etaSec: number | null;
      /** 0–100 */
      progress: number;
      ratePerMin: number;
    })
  | (Base & { kind: "paused"; usersAhead: number | null; progress: number })
  | (Base & {
      kind: "your_turn";
      msLeft: number;
      /** 0–100: share of the booking window that is left. */
      windowLeftPct: number;
    })
  | (Base & { kind: "expired" })
  | (Base & { kind: "ended" })
  | (Base & {
      kind: "error_offline";
      reason: "offline" | "fatal";
      /** The state we would show if the network worked: keeps the number on screen. */
      lastUsersAhead: number | null;
      /** Api error code behind a fatal reason (e.g. `ROOM_REQUIRES_LOGIN`), else null. */
      code?: string | null;
    });

export function progressPct(usersAhead: number | null, initialAhead: number | null): number {
  if (usersAhead === null || initialAhead === null || initialAhead <= 0) return 0;
  const pct = (1 - usersAhead / initialAhead) * 100;
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
}

function startsAtMs(state: RoomStateDoc | null): number | null {
  if (!state?.startsAt) return null;
  const ms = Date.parse(state.startsAt);
  return Number.isFinite(ms) ? ms : null;
}

/** End of the booking window, server-aligned ms: the server's deadline, else our own estimate. */
export function bookingDeadlineMs(flags: LocalFlags, nowMs: number): number {
  if (flags.eligibleUntilMs !== null) return flags.eligibleUntilMs;
  return (flags.eligibleAtMs ?? nowMs) + flags.bookingWindowSec * 1000;
}

/**
 * Pure view-model: `(ticket, state, now, flags) → one UI state`. Priority:
 * ended/cancelled > expired > challenge (no ticket) > offline > eligible (your turn) > paused >
 * prequeue > drawing > waiting.
 */
export function deriveViewModel(input: ViewModelInput): QueueViewModel {
  const { ticket, k, state, nowMs, flags } = input;
  const message = state?.message ?? null;
  const base: Base = { message };

  if (flags.cancelled || flags.ended) return { ...base, kind: "ended" };
  if (state?.phase === "post") return { ...base, kind: "ended" };
  // Review H15: a dormant (safety-net) room keeps honouring visitors who were already eligible.
  if (state?.phase === "dormant" && !(ticket && k !== null && k <= state.theta)) {
    return { ...base, kind: "ended" };
  }

  if (!ticket) {
    if (flags.fatalError) {
      return {
        ...base,
        kind: "error_offline",
        reason: "fatal",
        lastUsersAhead: null,
        code: flags.fatalError,
      };
    }
    if (flags.offline) {
      return { ...base, kind: "error_offline", reason: "offline", lastUsersAhead: null };
    }
    return { ...base, kind: "challenge", status: flags.joinStatus };
  }

  if (flags.eligibilityExpired) return { ...base, kind: "expired" };

  const position = state && k !== null ? computePosition(k, state) : null;
  const eligible = position?.eligible === true;
  const windowMs = flags.bookingWindowSec * 1000;

  if (eligible && bookingDeadlineMs(flags, nowMs) <= nowMs && flags.eligibleAtMs !== null) {
    return { ...base, kind: "expired" };
  }
  if (!eligible && ticket.exp * 1000 <= nowMs) return { ...base, kind: "expired" };

  if (flags.fatalError) {
    return {
      ...base,
      kind: "error_offline",
      reason: "fatal",
      lastUsersAhead: null,
      code: flags.fatalError,
    };
  }
  // First fetch still pending (restored ticket): neutral skeleton, not an error.
  if (!state && !flags.offline) return { ...base, kind: "drawing" };
  if (flags.offline || !state) {
    return {
      ...base,
      kind: "error_offline",
      reason: "offline",
      lastUsersAhead: flags.initialAhead === null ? null : (position?.usersAhead ?? null),
    };
  }

  if (eligible) {
    const msLeft = Math.max(0, bookingDeadlineMs(flags, nowMs) - nowMs);
    const windowLeftPct = windowMs > 0 ? Math.round((msLeft / windowMs) * 1000) / 10 : 0;
    return { ...base, kind: "your_turn", msLeft, windowLeftPct };
  }

  if (state.phase === "paused") {
    return {
      ...base,
      kind: "paused",
      usersAhead: position?.usersAhead ?? null,
      progress: progressPct(position?.usersAhead ?? null, flags.initialAhead),
    };
  }

  if (state.phase === "pre" || state.phase === "idle") {
    const starts = startsAtMs(state);
    return {
      ...base,
      kind: "prequeue",
      startsAtMs: starts,
      msUntilStart: starts === null ? null : Math.max(0, starts - nowMs),
    };
  }

  // phase === "queue"
  if (position === null || position.usersAhead === null) return { ...base, kind: "drawing" };
  const ratePerMin =
    state.rateObservedPerMin > 0 ? state.rateObservedPerMin : state.rateTargetPerMin;
  return {
    ...base,
    kind: "waiting",
    usersAhead: position.usersAhead,
    etaSec: position.etaSec,
    progress: progressPct(position.usersAhead, flags.initialAhead ?? position.usersAhead),
    ratePerMin,
  };
}

/** `mm:ss` (or `h:mm:ss` from one hour) split in parts for the countdown digits. */
export function splitDuration(ms: number): { h: number; m: number; s: number } {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 };
}

/** Rounded wait estimate in whole minutes (≥ 1 unless 0). */
export function etaMinutes(etaSec: number | null): number | null {
  if (etaSec === null) return null;
  if (etaSec <= 0) return 0;
  return Math.max(1, Math.round(etaSec / 60));
}

/** Update the sticky flags after a new (state, k) pair arrives. Pure. */
export function updateFlags(
  flags: LocalFlags,
  state: RoomStateDoc,
  k: number | null,
  serverNowMs: number,
): LocalFlags {
  if (k === null) return flags;
  const position = computePosition(k, state);
  let next = flags;
  if (position.usersAhead !== null && position.usersAhead > 0) {
    if (flags.initialAhead === null || position.usersAhead > flags.initialAhead) {
      next = { ...next, initialAhead: position.usersAhead };
    }
  }
  if (position.eligible && flags.eligibleAtMs === null) {
    next = { ...next, eligibleAtMs: serverNowMs };
  }
  return next;
}

/** `RoomInfo.showUsersAhead === false` removes the people-ahead number (progress + ETA stay). */
export function effectiveShow<T extends { usersAhead: boolean }>(
  show: T,
  showUsersAhead: boolean,
): T {
  return showUsersAhead ? show : { ...show, usersAhead: false };
}
