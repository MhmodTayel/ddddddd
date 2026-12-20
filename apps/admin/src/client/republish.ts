import type { RepublishResult } from "@flowgate/protocol";

export const REPUBLISH_HEADER = "x-flowgate-republish";

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : [];

function fromObject(v: unknown): RepublishResult | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!("failedRoomIds" in o) && !("republishedRoomIds" in o)) return null;
  return {
    republishedRoomIds: strings(o.republishedRoomIds),
    failedRoomIds: strings(o.failedRoomIds),
  };
}

function fromHeader(h: string | null): RepublishResult | null {
  if (!h) return null;
  try {
    return fromObject(JSON.parse(h));
  } catch {
    return null;
  }
}

const merge = (a: RepublishResult, b: RepublishResult): RepublishResult => ({
  republishedRoomIds: [...new Set([...a.republishedRoomIds, ...b.republishedRoomIds])],
  failedRoomIds: [...new Set([...a.failedRoomIds, ...b.failedRoomIds])],
});

/**
 * The republish outcome of a rule or integration change, wherever the API put it: the
 * `x-flowgate-republish` header (JSON `RepublishResult`), the response body itself, or a
 * `republish` / `republishResult` / `result` property of the body. Malformed input is ignored
 * (never throws); null when the response carries none.
 */
export function extractRepublish(header: string | null, body: unknown): RepublishResult | null {
  const found = [fromHeader(header), fromObject(body)];
  if (typeof body === "object" && body !== null) {
    const o = body as Record<string, unknown>;
    for (const k of ["republish", "republishResult", "result"]) found.push(fromObject(o[k]));
  }
  return found.reduce<RepublishResult | null>(
    (acc, r) => (r ? (acc ? merge(acc, r) : r) : acc),
    null,
  );
}

/** Does a response to this call report republishing? (rule and integration changes, review #86). */
export const republishes = (method: string, path: string): boolean =>
  method !== "GET" && (path.startsWith("/access-rules") || path.startsWith("/integrations"));

export type RepublishListener = (r: RepublishResult) => void;
