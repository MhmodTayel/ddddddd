import type { LayoutDoc, QueueUiState } from "@flowgate/protocol";
import type { RoomInfo } from "../client/types.ts";
import type { QueueViewModel } from "../domain/viewModel.ts";
import { safeLayout } from "../layout/validate.ts";
import { NO_GATE, NOOP_ACTIONS, type QueueController } from "./controller.ts";

export const UI_STATES: readonly QueueUiState[] = [
  "prequeue",
  "drawing",
  "waiting",
  "paused",
  "your_turn",
  "expired",
  "ended",
  "error_offline",
  "challenge",
];

export const isUiState = (v: unknown): v is QueueUiState =>
  typeof v === "string" && (UI_STATES as readonly string[]).includes(v);

const none = { message: null };

/** Fixed, realistic data for pinned states (admin builder iframe, screenshots). */
export function sampleViewModel(state: QueueUiState): QueueViewModel {
  switch (state) {
    case "prequeue":
      return { ...none, kind: "prequeue", msUntilStart: 6_137_000, startsAtMs: null };
    case "drawing":
      return { ...none, kind: "drawing" };
    case "waiting":
      return {
        ...none,
        kind: "waiting",
        usersAhead: 1284,
        etaSec: 134,
        progress: 36,
        ratePerMin: 576,
      };
    case "paused":
      return { ...none, kind: "paused", usersAhead: 800, progress: 60 };
    case "your_turn":
      return { ...none, kind: "your_turn", msLeft: 582_000, windowLeftPct: 97 };
    case "expired":
      return { ...none, kind: "expired" };
    case "ended":
      return { ...none, kind: "ended" };
    case "error_offline":
      return { ...none, kind: "error_offline", reason: "offline", lastUsersAhead: 1284 };
    case "challenge":
      return { ...none, kind: "challenge", status: "checking" };
  }
}

export const PREVIEW_INFO: RoomInfo = {
  rid: "preview",
  startsAt: null,
  defaultLocale: "en",
  identityPolicy: "none",
  access: "public",
  notifyAvailable: false,
  captcha: null,
  showUsersAhead: true,
  configVersion: 1,
  title: { en: "Egypt vs Morocco", ar: "مصر ضد المغرب" },
  venue: {
    en: "Cairo International Stadium · Fri 9 Jan, 21:00",
    ar: "استاد القاهرة الدولي · الجمعة ٩ يناير، ٢١:٠٠",
  },
  bookingWindowSec: 600,
};

export function previewController(
  state: QueueUiState,
  layout: LayoutDoc,
  nowMs: number,
): QueueController {
  return {
    vm: sampleViewModel(state),
    info: PREVIEW_INFO,
    state: null,
    queueId: "GX7-4F2K",
    nowMs,
    lastUpdateMs: nowMs - 2000,
    redeeming: false,
    redeemError: null,
    welcomeBack: false,
    powProgress: null,
    layout,
    layoutReady: true,
    gate: NO_GATE,
    actions: NOOP_ACTIONS,
  };
}

export type PreviewMessage =
  { kind: "layout"; layout: LayoutDoc } | { kind: "state"; state: QueueUiState };

/**
 * Accepts `{type:"flowgate:layout", layout}` / `{type:"flowgate:state", state}` only from the
 * admin origin. Anything else (wrong origin, wrong shape, invalid layout) is ignored.
 */
export function parsePreviewMessage(
  origin: string,
  data: unknown,
  allowedOrigin: string,
): PreviewMessage | null {
  if (origin !== allowedOrigin || typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  if (d.type === "flowgate:state" && isUiState(d.state)) return { kind: "state", state: d.state };
  if (d.type === "flowgate:layout" && typeof d.layout === "object" && d.layout !== null) {
    const layout = safeLayout(d.layout);
    return { kind: "layout", layout };
  }
  return null;
}
