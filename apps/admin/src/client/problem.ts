import type { AdminErrorCode, AdminProblem, ValidationIssue } from "@flowgate/protocol";

/** Any non-2xx admin API response, parsed from `application/problem+json` when possible. */
export class AdminApiError extends Error {
  readonly status: number;
  readonly code: AdminErrorCode;
  readonly issues: ValidationIssue[];

  constructor(status: number, code: AdminErrorCode, title: string, issues: ValidationIssue[] = []) {
    super(title);
    this.name = "AdminApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }

  /** 409: the revision in If-Match is stale (or a unique id / live-room rule was violated). */
  get isConflict(): boolean {
    return this.code === "CONFLICT";
  }

  /** 428: the PATCH had no If-Match header (a console bug: the client always sends it). */
  get isPreconditionRequired(): boolean {
    return this.code === "PRECONDITION_REQUIRED";
  }

  get isUnauthenticated(): boolean {
    return this.code === "UNAUTHENTICATED";
  }
}

const CODES: readonly AdminErrorCode[] = [
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "PRECONDITION_REQUIRED",
  "VALIDATION_FAILED",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA",
  "INTERNAL",
];

export function codeFromStatus(status: number): AdminErrorCode {
  switch (status) {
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
    case 422:
      return "VALIDATION_FAILED";
    default:
      return "INTERNAL";
  }
}

const isIssue = (v: unknown): v is ValidationIssue =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as ValidationIssue).path === "string" &&
  typeof (v as ValidationIssue).message === "string";

/** Parse a response body; never throws. Non-problem bodies map from the HTTP status. */
export function parseProblem(
  status: number,
  contentType: string | null,
  body: unknown,
): AdminApiError {
  const isProblem = (contentType ?? "").includes("application/problem+json");
  if (isProblem && typeof body === "object" && body !== null) {
    const p = body as Partial<AdminProblem>;
    const code = CODES.includes(p.code as AdminErrorCode)
      ? (p.code as AdminErrorCode)
      : codeFromStatus(status);
    const issues = Array.isArray(p.issues) ? p.issues.filter(isIssue) : [];
    return new AdminApiError(status, code, p.title ?? `HTTP ${status}`, issues);
  }
  return new AdminApiError(status, codeFromStatus(status), `HTTP ${status}`);
}
