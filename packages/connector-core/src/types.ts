import type { KeyObject } from "node:crypto";
import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import type { ConnectorSecret } from "@flowgate/protocol/node";
import type { CompiledRules } from "./matcher.ts";

/**
 * CONTRACT GAP: the native-client marker header is not in `HEADERS` (contract.ts). Defined here
 * until the architect adds it.
 */
export const NATIVE_CLIENT_HEADER = "x-flowgate-client";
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
  /** GET + Accept text/html + no x-flowgate-ajax header (see `isNavigationRequest`). */
  isNavigation: boolean;
}

export type ConsumeResult = "ok" | "already_used" | "unavailable";

/** Server-to-server calls to the Front API. Implementations must never throw. */
export interface FrontApiPort {
  /** `POST /v1/admissions/{jti}/consume` */
  consume(jti: string, rid: string): Promise<ConsumeResult>;
  /** `POST /v1/rooms/{rid}/tickets/{qid}/cancel` with `{reason: "completed"}`. True on success. */
  cancel(rid: string, qid: string): Promise<boolean>;
}

export type ConnectorEvent =
  | { type: "token_rejected"; rid: string; reason: string }
  | { type: "consume_failed_open"; rid: string; jti: string }
  | { type: "consume_failed_closed"; rid: string; jti: string }
  | { type: "cancel_failed"; rid: string; qid: string }
  | { type: "unknown_room"; rid: string }
  | { type: "safety_net_not_implemented"; rid: string };

export interface ConnectorContext {
  snapshot: IntegrationConfigSnapshot;
  /** Compiled `snapshot.rules`; compiled (and cached per snapshot object) when omitted. */
  compiled?: CompiledRules;
  admissionKeys: Map<string, KeyObject>;
  /** Keyring: the `active` entry signs session cookies; all entries verify. */
  integrationKeys: readonly ConnectorSecret[];
  pepper: Uint8Array | string;
  nowSec: number;
  frontApi: FrontApiPort;
  onEvent?: (e: ConnectorEvent) => void;
}

export type ResponseHeaders = Record<string, string>;

export type Decision =
  | { type: "pass"; setCookies: string[]; responseHeaders: ResponseHeaders }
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
  | { type: "ignore" };
