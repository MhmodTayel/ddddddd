import type { CopyKey, QueueUiState, SlotName } from "@flowgate/protocol";

const COPY_KEY_MAP: Record<CopyKey, true> = {
  "page.title": true,
  "event.name": true,
  "prequeue.title": true,
  "prequeue.body": true,
  "drawing.title": true,
  "waiting.title": true,
  "waiting.body": true,
  "waiting.dontClose": true,
  "paused.title": true,
  "paused.body": true,
  "yourTurn.title": true,
  "yourTurn.body": true,
  "yourTurn.cta": true,
  "expired.title": true,
  "expired.body": true,
  "ended.title": true,
  "ended.body": true,
  "offline.title": true,
  "leave.confirm": true,
};
export const COPY_KEYS = new Set<string>(Object.keys(COPY_KEY_MAP));

export const PLACEHOLDERS = new Set([
  "usersAhead",
  "eta",
  "eventName",
  "startsAt",
  "timeLeft",
  "queueId",
]);

const SLOT_MAP: Record<SlotName, true> = {
  "queue-status": true,
  countdown: true,
  notice: true,
  "language-switch": true,
  "leave-button": true,
  "queue-id": true,
};
export const SLOT_NAMES = Object.keys(SLOT_MAP) as SlotName[];
export const isSlotName = (v: unknown): v is SlotName =>
  typeof v === "string" && Object.hasOwn(SLOT_MAP, v);

export const QUEUE_UI_STATES = new Set<QueueUiState>([
  "prequeue",
  "drawing",
  "waiting",
  "paused",
  "your_turn",
  "expired",
  "ended",
  "error_offline",
  "challenge",
]);

/**
 * Defence in depth: tokens the queue page's `isSafeCss` rejects outright (a failing check there
 * replaces the whole layout with the default). Output CSS must never contain them.
 */
export const PAGE_CSS_FORBIDDEN =
  /@import|expression\s*\(|javascript:|<\/?style|<script|behavior\s*:|-moz-binding/i;
