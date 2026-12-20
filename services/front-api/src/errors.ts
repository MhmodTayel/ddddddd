import { API_ERROR_STATUS, type ApiErrorCode } from "@flowgate/protocol";

/** Thrown by handlers; the error handler renders it as application/problem+json. */
export class HttpError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly retryAfterSec?: number;
  constructor(
    code: ApiErrorCode,
    opts: { message?: string; status?: number; retryAfterSec?: number } = {},
  ) {
    super(opts.message ?? code);
    this.code = code;
    this.status = opts.status ?? API_ERROR_STATUS[code];
    this.retryAfterSec = opts.retryAfterSec;
  }
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: ApiErrorCode;
  retryAfterSec?: number;
}

export function toProblem(e: HttpError): Problem {
  return {
    type: `urn:flowgate:error:${e.code}`,
    title: e.message,
    status: e.status,
    code: e.code,
    ...(e.retryAfterSec === undefined ? {} : { retryAfterSec: e.retryAfterSec }),
  };
}
