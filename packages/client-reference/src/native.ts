import { HEADERS } from "@flowgate/protocol";

export interface QueueRequired {
  rid: string;
  enqueueUrl: string;
}

/**
 * Recognises the connector's native response: HTTP 403, header `x-flowgate-queue: {rid}` and body
 * `{code:"QUEUE_REQUIRED", rid, enqueueUrl}`. Returns null for any other response (including a 403
 * from the app's own backend), so it is safe to call on every 403.
 */
export function parseQueueRequired(
  status: number,
  header: (name: string) => string | null | undefined,
  body: unknown,
): QueueRequired | null {
  if (status !== 403) return null;
  const rid = header(HEADERS.queue);
  if (!rid || typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.code !== "QUEUE_REQUIRED" || b.rid !== rid || typeof b.enqueueUrl !== "string") return null;
  return { rid, enqueueUrl: b.enqueueUrl };
}

/** Headers for the retry of the protected API call after `redeem`. */
export function admissionHeaders(admissionToken: string): Record<string, string> {
  return { [HEADERS.client]: "native", [HEADERS.token]: admissionToken };
}

/** Headers for every later call to the protected API once the session token was captured. */
export function sessionHeaders(sessionToken: string | null): Record<string, string> {
  return {
    [HEADERS.client]: "native",
    ...(sessionToken ? { [HEADERS.session]: sessionToken } : {}),
  };
}
