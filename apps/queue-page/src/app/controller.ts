import type { LayoutDoc, RoomStateDoc } from "@flowgate/protocol";
import type { RoomInfo } from "../client/types.ts";
import type { QueueViewModel } from "../domain/viewModel.ts";

export type RedeemError = "busy" | "paused" | "generic" | null;

/**
 * The step before joining: an invite code for invite-only rooms without an `inv` link token, and/or
 * the "notify me" choice. `null` fields mean nothing to ask.
 */
export interface JoinGate {
  /** The visitor must type an invite code (invite-only room, no usable link token). */
  needsCode: boolean;
  /** Offer the "notify me when my turn is near" checkbox (`RoomInfo.notifyAvailable`). */
  notifyOffered: boolean;
  /** The last enqueue was refused: no invite presented, or the invite was not accepted. */
  error: "required" | "invalid" | null;
}

export interface QueueActions {
  redeem(): void;
  leave(): void;
  requeue(): void;
  retry(): void;
  submitCaptcha(token: string): void;
  /** Leaves the join gate: joins with the typed code (if any) and the notify choice. */
  submitGate(choice: { code?: string; notify: boolean }): void;
}

/** Everything the UI needs; produced by `useQueue` (live) or `usePreviewController`. */
export interface QueueController {
  vm: QueueViewModel;
  info: RoomInfo;
  state: RoomStateDoc | null;
  queueId: string | null;
  nowMs: number;
  /** Server time of the last successful state fetch, for "updated N s ago". */
  lastUpdateMs: number | null;
  redeeming: boolean;
  redeemError: RedeemError;
  /** The server returned an existing place (`EnqueueResponse.existing`): "welcome back". */
  welcomeBack: boolean;
  /** PoW progress 0..100 while solving, else `null`. */
  powProgress: number | null;
  layout: LayoutDoc;
  /** False until the room's layout is known, so a branded room never flashes the default look. */
  layoutReady: boolean;
  gate: JoinGate;
  actions: QueueActions;
}

export const NOOP_ACTIONS: QueueActions = {
  redeem() {},
  leave() {},
  requeue() {},
  retry() {},
  submitCaptcha() {},
  submitGate() {},
};

export const NO_GATE: JoinGate = { needsCode: false, notifyOffered: false, error: null };
