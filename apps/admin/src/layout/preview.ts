import type { LayoutDoc, QueueUiState } from "@flowgate/protocol";
import { t } from "../i18n/index.ts";

export const PREVIEW_STATES: { state: QueueUiState }[] = [
  { state: "prequeue" },
  { state: "drawing" },
  { state: "waiting" },
  { state: "paused" },
  { state: "your_turn" },
  { state: "expired" },
  { state: "ended" },
  { state: "error_offline" },
  { state: "challenge" },
];

/** Localized name of a preview state. */
export const stateLabel = (s: QueueUiState): string => t.copyEditor.states[s] ?? s;

export interface PreviewOptions {
  /** Force the colour scheme of the preview, or "auto" to keep the document's own setting. */
  scheme: "auto" | "light" | "dark";
}

/**
 * The layout message: the draft with `theme.colorScheme` forced to the previewed scheme, so the
 * light/dark toggle works through the existing preview protocol.
 */
export function layoutMessage(layout: LayoutDoc, opts: PreviewOptions) {
  return {
    type: "flowgate:layout" as const,
    layout:
      opts.scheme === "auto"
        ? layout
        : { ...layout, theme: { ...layout.theme, colorScheme: opts.scheme } },
  };
}

export function stateMessage(state: QueueUiState) {
  return { type: "flowgate:state" as const, state };
}

/** Iframe URL. `lang` is read once by the queue page at load, so changing it reloads the frame. */
export function previewUrl(
  origin: string,
  opts: { state: QueueUiState; lang: "en" | "ar"; layout?: "blocks" | "html" },
): string {
  const u = new URL("/", origin);
  u.searchParams.set("preview", "1");
  u.searchParams.set("mock", "1");
  u.searchParams.set("state", opts.state);
  u.searchParams.set("lang", opts.lang);
  if (opts.layout) u.searchParams.set("layout", opts.layout);
  return u.toString();
}

/** Messages must go to the queue page's origin only (never "*"). */
export function targetOrigin(url: string): string {
  return new URL(url).origin;
}

export type Device = "mobile" | "tablet" | "desktop";
export const DEVICES: readonly Device[] = ["mobile", "tablet", "desktop"];

/** Logical viewport of each device in the preview frame (px). */
export const DEVICE_VIEWPORT: Record<Device, { width: number; height: number }> = {
  mobile: { width: 390, height: 720 },
  tablet: { width: 768, height: 920 },
  desktop: { width: 1280, height: 800 },
};

/** CSS scale that fits the device viewport into `available` px (never enlarges, never below 25 %). */
export function previewScale(available: number, device: Device): number {
  if (!(available > 0)) return 1;
  return Math.min(1, Math.max(0.25, available / DEVICE_VIEWPORT[device].width));
}

/** Text direction of a preview language: what the RTL/LTR toggle switches. */
export const previewDir = (lang: "en" | "ar"): "ltr" | "rtl" => (lang === "ar" ? "rtl" : "ltr");
