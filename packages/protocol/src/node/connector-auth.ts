import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { b64uDecode, b64uEncode } from "../base64url.ts";

/**
 * Server-to-server request signing between connectors / Tazkarti services and the Front API
 * (consume, cancel, try-pass). ARCHITECT-OWNED canonical form:
 *
 *   canonical = METHOD "\n" PATH_WITH_QUERY "\n" TIMESTAMP_SEC "\n" hex(sha256(body))
 *   signature = base64url(HMAC-SHA256(integrationSecret[kid], canonical))
 *
 * Headers: x-flowgate-integration (iid), x-flowgate-kid, x-flowgate-timestamp, x-flowgate-signature.
 * The receiver accepts |now - timestamp| ≤ 60 s.
 */
export const CONNECTOR_AUTH_HEADERS = {
  integration: "x-flowgate-integration",
  kid: "x-flowgate-kid",
  timestamp: "x-flowgate-timestamp",
  signature: "x-flowgate-signature",
} as const;

export const CONNECTOR_AUTH_WINDOW_SEC = 60;

export interface ConnectorSecret {
  kid: string;
  secret: string; // base64url
  status: "active" | "next" | "retired";
}

export function canonicalRequest(
  method: string,
  pathWithQuery: string,
  ts: number,
  body: string,
): string {
  const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
  return `${method.toUpperCase()}\n${pathWithQuery}\n${ts}\n${bodyHash}`;
}

export function signConnectorRequest(
  req: { method: string; pathWithQuery: string; body: string },
  auth: { iid: string; kid: string; secret: string },
  nowSec: number = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const mac = createHmac("sha256", b64uDecode(auth.secret))
    .update(canonicalRequest(req.method, req.pathWithQuery, nowSec, req.body))
    .digest();
  return {
    [CONNECTOR_AUTH_HEADERS.integration]: auth.iid,
    [CONNECTOR_AUTH_HEADERS.kid]: auth.kid,
    [CONNECTOR_AUTH_HEADERS.timestamp]: String(nowSec),
    [CONNECTOR_AUTH_HEADERS.signature]: b64uEncode(mac),
  };
}

export type ConnectorAuthResult =
  | { ok: true; iid: string; kid: string }
  | {
      ok: false;
      reason: "missing" | "unknown_integration" | "unknown_kid" | "stale" | "bad_signature";
    };

/** `secrets`: iid → its secrets (active, next and retired all verify). */
export function verifyConnectorRequest(
  req: {
    method: string;
    pathWithQuery: string;
    body: string;
    headers: Record<string, string | undefined>;
  },
  secrets: ReadonlyMap<string, readonly ConnectorSecret[]>,
  nowSec: number = Math.floor(Date.now() / 1000),
): ConnectorAuthResult {
  const h = req.headers;
  const iid = h[CONNECTOR_AUTH_HEADERS.integration];
  const kid = h[CONNECTOR_AUTH_HEADERS.kid];
  const tsRaw = h[CONNECTOR_AUTH_HEADERS.timestamp];
  const sig = h[CONNECTOR_AUTH_HEADERS.signature];
  if (!iid || !kid || !tsRaw || !sig || !/^\d{1,12}$/.test(tsRaw))
    return { ok: false, reason: "missing" };
  const list = secrets.get(iid);
  if (!list) return { ok: false, reason: "unknown_integration" };
  const entry = list.find((s) => s.kid === kid);
  if (!entry) return { ok: false, reason: "unknown_kid" };
  const ts = Number(tsRaw);
  if (Math.abs(nowSec - ts) > CONNECTOR_AUTH_WINDOW_SEC) return { ok: false, reason: "stale" };
  const expected = createHmac("sha256", b64uDecode(entry.secret))
    .update(canonicalRequest(req.method, req.pathWithQuery, ts, req.body))
    .digest();
  let given: Uint8Array;
  try {
    given = b64uDecode(sig);
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, iid, kid };
}
