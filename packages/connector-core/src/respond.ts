import type { Decision, FlowGateVisitor } from "./types.ts";

/** What an adapter must do with the current request. Framework-neutral. */
export type Outcome =
  | {
      kind: "continue";
      headers: Record<string, string>;
      setCookies: string[];
      /** Who was let through (passes backed by a session only); adapters expose it to the app. */
      visitor?: FlowGateVisitor;
    }
  | {
      kind: "respond";
      status: number;
      /** Includes `location` for redirects. */
      headers: Record<string, string>;
      setCookies: string[];
      /** JSON body (adapters serialize and set `content-type: application/json`). */
      body?: unknown;
    };

export const CONTINUE: Outcome = { kind: "continue", headers: {}, setCookies: [] };

/** Translate a decision into an adapter-neutral outcome. The only place that does this. */
export function outcomeFor(d: Decision): Outcome {
  switch (d.type) {
    case "ignore":
      return CONTINUE;
    case "pass":
      return {
        kind: "continue",
        headers: d.responseHeaders,
        setCookies: d.setCookies,
        ...(d.visitor ? { visitor: d.visitor } : {}),
      };
    case "cancel":
      return { kind: "continue", headers: d.responseHeaders, setCookies: d.setCookies };
    case "redirect":
      return {
        kind: "respond",
        status: d.status,
        headers: { ...d.responseHeaders, "cache-control": "no-store", location: d.location },
        setCookies: d.setCookies,
      };
    case "fail-closed":
      return FAIL_CLOSED;
    case "ajax-queue":
      return {
        kind: "respond",
        status: d.status,
        headers: { ...d.responseHeaders, "cache-control": "no-store" },
        setCookies: [],
      };
    case "native-queue":
      return {
        kind: "respond",
        status: d.status,
        headers: { ...d.responseHeaders, "cache-control": "no-store" },
        setCookies: [],
        body: d.body,
      };
  }
}

/** Active rooms fail closed: an internal error must never admit the visitor. */
export const FAIL_CLOSED: Outcome = {
  kind: "respond",
  status: 503,
  headers: { "cache-control": "no-store", "retry-after": "5" },
  setCookies: [],
  body: { code: "CONNECTOR_ERROR" },
};
