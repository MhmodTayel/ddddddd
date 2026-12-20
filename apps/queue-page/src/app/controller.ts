import type { LayoutDoc, RoomStateDoc } from "@flowgate/protocol";
import type { RoomInfo } from "../client/types.ts";
import type { QueueViewModel } from "../domain/viewModel.ts";

export type RedeemError = "busy" | "paused" | "generic" | null;

export interface QueueActions {
  redeem(): void;
  leave(): void;
  requeue(): void;
  retry(): void;
  submitCaptcha(token: string): void;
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
  actions: QueueActions;
}

export const NOOP_ACTIONS: QueueActions = {
  redeem() {},
  leave() {},
  requeue() {},
  retry() {},
  submitCaptcha() {},
};
