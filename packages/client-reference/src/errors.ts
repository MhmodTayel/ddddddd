import type { ApiErrorCode } from "@flowgate/protocol";

/** Every failure the client surfaces. `code` is the Front API error code, or a client-side code. */
export class FlowGateError extends Error {
  constructor(
    public readonly code: ApiErrorCode | "NETWORK" | "ABORTED" | "BAD_RESPONSE" | "BAD_SIGNATURE",
    message: string,
    public readonly status?: number,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "FlowGateError";
  }
}

/** Errors worth retrying with the same request: transient network/server conditions. */
export function isTransient(e: unknown): boolean {
  if (!(e instanceof FlowGateError)) return false;
  return (
    e.code === "NETWORK" ||
    e.code === "UNAVAILABLE" ||
    e.code === "TOO_MANY_REQUESTS" ||
    e.code === "INTERNAL" ||
    e.status === 502 ||
    e.status === 504
  );
}
