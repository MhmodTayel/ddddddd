import {
  type AdmissionReason,
  HEADERS,
  type IntegrationConfigSnapshot,
  QID_PATTERN,
  type TryPassRequest,
} from "@flowgate/protocol";
import type { ConnectorSecret } from "@flowgate/protocol/node";
import type { ConnectorCrypto, VerifyKey } from "./crypto.ts";
import type { CompiledRules } from "./matcher.ts";

/** Native-app marker header (ADR-0016). */
export const NATIVE_CLIENT_HEADER = HEADERS.client;
export const NATIVE_CLIENT_VALUE = "native";

export interface ConnectorRequest {
  method: string;
  /** Absolute URL as seen by the visitor (scheme + host + path + query). */
  url: string;
  /** Lowercase header names. */
  headers: Record<string, string>;
  cookies: Record<string, string>;
  /** Resolved by the host app (logged-in user). */
  userId?: string;
  /** Client IP as resolved by the host framework (trust-proxy aware). Only used to hash `iph` for try-pass. */
  ip?: string;
  /** GET + Accept text/html + no x-flowgate-ajax header (see `isNavigationRequest`). */
  isNavigation: boolean;
}

/**
 * `forbidden` (403 FORBIDDEN) and `unauthorized` (401 UNAUTHORIZED) are *configuration errors*
 * (wrong integration keys, or the integration is not allowed for this room). They are handled
 * like `unavailable` (the room's `consumeFailPolicy` decides) but are reported loudly through
 * the `front_api_config_error` event.
 */
export type ConsumeResult = "ok" | "already_used" | "unavailable" | "forbidden" | "unauthorized";

/** Front API operation names used in `front_api_config_error`. */
export type FrontApiOp = "consume" | "cancel" | "try-pass";

/**
 * Result of `POST /v1/rooms/{rid}/try-pass`. Anything that is not a well-formed 200 answer (timeout,
 * network error, 4xx/5xx, bad body) is `error`: the room's `timeoutPolicy` then decides.
 */
export type TryPassOutcome =
  | { kind: "pass"; admissionToken: string }
  | { kind: "queue"; queueUrl: string }
  | { kind: "error"; reason: "timeout" | "network" | "http" | "bad_response"; status?: number };

/** Server-to-server calls to the Front API. Implementations must never throw. */
export interface FrontApiPort {
  /** `POST /v1/admissions/{jti}/consume` */
  consume(jti: string, rid: string): Promise<ConsumeResult>;
  /** `POST /v1/rooms/{rid}/tickets/{qid}/cancel` with `{reason: "completed"}`. True on success. */
  cancel(rid: string, qid: string): Promise<boolean>;
  /** `POST /v1/rooms/{rid}/try-pass` (safety-net rooms), aborted after `timeoutMs`. Never throws. */
  tryPass(rid: string, body: TryPassRequest, timeoutMs: number): Promise<TryPassOutcome>;
}

export type ConnectorEvent =
  | { type: "token_rejected"; rid: string; reason: string }
  | { type: "consume_failed_open"; rid: string; jti: string }
  | { type: "consume_failed_closed"; rid: string; jti: string }
  | { type: "cancel_failed"; rid: string; qid: string }
  | { type: "front_api_config_error"; op: FrontApiOp; status: 401 | 403; rid: string }
  | { type: "unknown_room"; rid: string }
  /** try-pass got no HTTP response (timeout, network); `policy` is what the room's timeoutPolicy did. */
  | { type: "try_pass_failed"; rid: string; reason: string; policy: "open" | "closed" }
  /**
   * Review H1: try-pass failed CLOSED regardless of `timeoutPolicy`: `http_response` (any non-200
   * answer or an unparsable body: the Front API decided or is degraded) or `recent_queue` (no
   * answer, but this room was last answered "queue" within `TRY_PASS_ACTIVE_MEMORY_SEC`).
   */
  | {
      type: "try_pass_fail_closed";
      rid: string;
      reason: string;
      why: "http_response" | "recent_queue";
    }
  /** Review H13: no admission key carries `fg_use` (legacy pinnedJwks / old JWKS): all keys accepted. */
  | { type: "jwks_legacy_keys"; keys: number };

/** Last try-pass answer per room (Review H1), kept per connector instance. */
export interface TryPassMemory {
  get(rid: string): { answer: "pass" | "queue"; atSec: number } | undefined;
  set(rid: string, answer: "pass" | "queue", atSec: number): void;
  /** Forget everything (tests). */
  clear(): void;
}

/** Map-backed {@link TryPassMemory}; bounded by the (small) number of safety-net rooms. */
export function createTryPassMemory(): TryPassMemory {
  const m = new Map<string, { answer: "pass" | "queue"; atSec: number }>();
  return {
    get: (rid) => m.get(rid),
    set: (rid, answer, atSec) => void m.set(rid, { answer, atSec }),
    clear: () => m.clear(),
  };
}

export interface ConnectorContext {
  snapshot: IntegrationConfigSnapshot;
  /** Compiled `snapshot.rules`; compiled (and cached per snapshot object) when omitted. */
  compiled?: CompiledRules;
  admissionKeys: Map<string, VerifyKey>;
  /** Keyring: the `active` entry signs session cookies; all entries verify. */
  integrationKeys: readonly ConnectorSecret[];
  pepper: Uint8Array | string;
  nowSec: number;
  /** Crypto primitives; default: `node:crypto` on Node, WebCrypto on edge runtimes (`#default-crypto`). */
  crypto?: ConnectorCrypto;
  /** Shadow mode: never call try-pass; report `would_try_pass` instead. */
  shadow?: boolean;
  frontApi: FrontApiPort;
  /** Last try-pass answer per room (Review H1); omit to disable the recent-queue rule. */
  tryPassMemory?: TryPassMemory;
  onEvent?: (e: ConnectorEvent) => void;
}

export type ResponseHeaders = Record<string, string>;

/** Re-exported from the protocol contract (shared with the event-bridge). */
export { QID_PATTERN };

/** True when `qid` is a real queue id (see {@link QID_PATTERN}). */
export const isRealQid = (qid: string): boolean => QID_PATTERN.test(qid);

/**
 * Who the connector let through, for the host application (e.g. to put `flowgateQid` into
 * `order.completed` events). Only present on passes backed by a valid or just-issued session.
 */
export interface FlowGateVisitor {
  rid: string;
  /** Present only when it is a real queue id; absent for pseudo qids like `"timeout"`. */
  qid?: string;
  /** How the visitor was admitted (the session's `rt`). */
  reason: AdmissionReason;
  /** Where the session came from: the room cookie or the `x-flowgate-session` header. */
  via: "cookie" | "header";
}

export type Decision =
  | {
      type: "pass";
      setCookies: string[];
      responseHeaders: ResponseHeaders;
      visitor?: FlowGateVisitor;
    }
  | {
      type: "redirect";
      status: 302;
      location: string;
      setCookies: string[];
      responseHeaders: ResponseHeaders;
    }
  | { type: "ajax-queue"; status: 200; responseHeaders: ResponseHeaders }
  | {
      type: "native-queue";
      status: 403;
      responseHeaders: ResponseHeaders;
      body: { code: "QUEUE_REQUIRED"; rid: string; enqueueUrl: string };
    }
  | { type: "cancel"; setCookies: string[]; responseHeaders: ResponseHeaders }
  /** Active-room failure that must not admit (try-pass unavailable + timeoutPolicy "closed"): HTTP 503. */
  | { type: "fail-closed" }
  | { type: "ignore" };

/**
 * A decision plus the facts needed to observe it (shadow mode, metrics). `reason` is a stable,
 * low-cardinality label: `no_rule`, `ignore_rule`, `bad_url`, `unknown_room`, `room_disabled`,
 * `session`, `session_linked`, `token_accepted`, `no_session`, `token_rejected:<why>`,
 * `cancel`, `cancel_no_session`, and for safety-net rooms `try_pass_pass`, `try_pass_queue`,
 * `try_pass_timeout_open`, `try_pass_timeout_closed`, `try_pass_http_closed`, `try_pass_recent_queue_closed`,
 * `would_try_pass`.
 */
export interface DecisionDetail {
  decision: Decision;
  rid?: string;
  reason: string;
}
