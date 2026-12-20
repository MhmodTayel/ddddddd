import type { LayoutDoc, QueueUiState } from "@flowgate/protocol";

export const PREVIEW_STATES: { state: QueueUiState; label: string }[] = [
  { state: "prequeue", label: "Pre-queue" },
  { state: "drawing", label: "Drawing" },
  { state: "waiting", label: "Waiting" },
  { state: "paused", label: "Paused" },
  { state: "your_turn", label: "Your turn" },
  { state: "expired", label: "Expired" },
  { state: "ended", label: "Ended" },
  { state: "error_offline", label: "Offline" },
  { state: "challenge", label: "Challenge" },
];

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
