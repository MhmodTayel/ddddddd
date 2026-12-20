import type { AdminErrorCode, AdminProblem, ValidationIssue } from "@flowgate/protocol";
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from "@nestjs/common";
import type { FastifyReply } from "fastify";

const STATUS: Record<AdminErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_REQUIRED: 428,
  VALIDATION_FAILED: 422,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA: 415,
  INTERNAL: 500,
};

const TITLE: Record<AdminErrorCode, string> = {
  UNAUTHENTICATED: "Authentication required",
  FORBIDDEN: "Forbidden",
  NOT_FOUND: "Not found",
  CONFLICT: "Conflict",
  PRECONDITION_REQUIRED: "Precondition required",
  VALIDATION_FAILED: "Validation failed",
  PAYLOAD_TOO_LARGE: "Payload too large",
  UNSUPPORTED_MEDIA: "Unsupported media type",
  INTERNAL: "Internal error",
};

/** Throw this from services; the filter turns it into application/problem+json. */
export class AdminError extends Error {
  readonly status: number;
  constructor(
    readonly code: AdminErrorCode,
    message?: string,
    readonly issues?: ValidationIssue[],
  ) {
    super(message ?? TITLE[code]);
    this.status = STATUS[code];
  }
}

export const issue = (
  path: string,
  code: string,
  message: string,
  severity: "error" | "warning" = "error",
): ValidationIssue => ({ path, code, message, severity });

export const validationFailed = (issues: ValidationIssue[]): AdminError =>
  new AdminError("VALIDATION_FAILED", "Request validation failed", issues);

const codeForStatus = (s: number): AdminErrorCode => {
  switch (s) {
    case 401:
      return "UNAUTHENTICATED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 428:
      return "PRECONDITION_REQUIRED";
    case 413:
      return "PAYLOAD_TOO_LARGE";
    case 415:
      return "UNSUPPORTED_MEDIA";
    case 400:
    case 422:
      return "VALIDATION_FAILED";
    default:
      return "INTERNAL";
  }
};

export function toProblem(err: unknown): { status: number; body: AdminProblem } {
  if (err instanceof AdminError) {
    const body: AdminProblem = {
      type: `https://flowgate.dev/problems/${err.code.toLowerCase()}`,
      title: err.message,
      status: err.status,
      code: err.code,
    };
    if (err.issues) body.issues = err.issues;
    return { status: err.status, body };
  }
  // Nest HttpException (unknown route, ...) and Fastify errors (bad JSON, too large body).
  const status =
    err instanceof HttpException
      ? err.getStatus()
      : typeof (err as { statusCode?: unknown })?.statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
  const code = codeForStatus(status);
  const final = code === "INTERNAL" ? 500 : status === 400 ? 422 : status;
  const title = code === "INTERNAL" ? TITLE.INTERNAL : (err as Error).message || TITLE[code];
  return {
    status: final,
    body: {
      type: `https://flowgate.dev/problems/${code.toLowerCase()}`,
      title,
      status: final,
      code,
    },
  };
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly onInternal: (err: unknown) => void) {}
  catch(err: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const { status, body } = toProblem(err);
    if (status >= 500) this.onInternal(err);
    void reply.status(status).header("content-type", "application/problem+json").send(body);
  }
}
