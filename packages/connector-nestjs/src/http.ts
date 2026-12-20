import type { IncomingHttpHeaders } from "node:http";
import {
  type ConnectorRequest,
  isNavigationRequest,
  type Outcome,
  parseCookieHeader,
} from "@flowgate/connector-core";

export function lowerHeaders(h: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

/** Common view of an Express request and a Fastify request. */
export interface RequestView {
  method: string;
  headers: IncomingHttpHeaders;
  protocol: string;
  host: string;
  /** Path + query exactly as received (Express: `originalUrl`). */
  url: string;
  /** Client IP resolved by the framework (honours its trust-proxy setting). */
  ip?: string | undefined;
}

export function toConnectorRequest(v: RequestView, userId: string | undefined): ConnectorRequest {
  const headers = lowerHeaders(v.headers);
  return {
    method: v.method,
    url: `${v.protocol}://${v.host}${v.url || "/"}`,
    headers,
    cookies: parseCookieHeader(headers.cookie),
    ...(userId ? { userId } : {}),
    ...(v.ip ? { ip: v.ip } : {}),
    isNavigation: isNavigationRequest(v.method, headers),
  };
}

/** Serialized JSON body of a `respond` outcome, if any. */
export const bodyOf = (o: Outcome): string | undefined =>
  o.kind === "respond" && o.body !== undefined ? JSON.stringify(o.body) : undefined;
