import type { CopyKey, QueueUiState } from "@flowgate/protocol";

export const PLACEHOLDERS = [
  "usersAhead",
  "eta",
  "eventName",
  "startsAt",
  "timeLeft",
  "queueId",
] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];

export interface CopyKeyInfo {
  key: CopyKey;
  group: "General" | "Pre-queue" | "Waiting" | "Your turn" | "Other states";
  label: string;
  multiline: boolean;
}

export const COPY_KEYS: CopyKeyInfo[] = [
  { key: "page.title", group: "General", label: "Browser tab title", multiline: false },
  { key: "event.name", group: "General", label: "Event name", multiline: false },
  { key: "prequeue.title", group: "Pre-queue", label: "Title", multiline: false },
  { key: "prequeue.body", group: "Pre-queue", label: "Body", multiline: true },
  { key: "drawing.title", group: "Pre-queue", label: "Drawing title", multiline: false },
  { key: "waiting.title", group: "Waiting", label: "Title", multiline: false },
  { key: "waiting.body", group: "Waiting", label: "Body", multiline: true },
  { key: "waiting.dontClose", group: "Waiting", label: "Don't close reminder", multiline: true },
  { key: "paused.title", group: "Waiting", label: "Paused title", multiline: false },
  { key: "paused.body", group: "Waiting", label: "Paused body", multiline: true },
  { key: "yourTurn.title", group: "Your turn", label: "Title", multiline: false },
  { key: "yourTurn.body", group: "Your turn", label: "Body", multiline: true },
  { key: "yourTurn.cta", group: "Your turn", label: "Button label", multiline: false },
  { key: "expired.title", group: "Other states", label: "Expired title", multiline: false },
  { key: "expired.body", group: "Other states", label: "Expired body", multiline: true },
  { key: "ended.title", group: "Other states", label: "Ended title", multiline: false },
  { key: "ended.body", group: "Other states", label: "Ended body", multiline: true },
  { key: "offline.title", group: "Other states", label: "Offline title", multiline: false },
  { key: "leave.confirm", group: "Other states", label: "Leave confirmation", multiline: false },
];

export const COPY_GROUPS = [...new Set(COPY_KEYS.map((k) => k.group))];

/** Which UI state shows which copy keys (to jump the preview when a field is focused). */
export const COPY_STATE: Partial<Record<CopyKey, QueueUiState>> = {
  "prequeue.title": "prequeue",
  "prequeue.body": "prequeue",
  "drawing.title": "drawing",
  "waiting.title": "waiting",
  "waiting.body": "waiting",
  "waiting.dontClose": "waiting",
  "paused.title": "paused",
  "paused.body": "paused",
  "yourTurn.title": "your_turn",
  "yourTurn.body": "your_turn",
  "yourTurn.cta": "your_turn",
  "expired.title": "expired",
  "expired.body": "expired",
  "ended.title": "ended",
  "ended.body": "ended",
  "offline.title": "error_offline",
};

/** Unknown `{placeholders}` in a text (the publisher rejects them). */
export function unknownPlaceholders(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\{([A-Za-z]+)\}/g)) {
    const n = m[1] ?? "";
    if (!(PLACEHOLDERS as readonly string[]).includes(n)) out.push(n);
  }
  return out;
}
