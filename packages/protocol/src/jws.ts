import { b64uDecode, b64uDecodeString, b64uEncodeString, utf8Encode } from "./base64url.ts";
import type { JwsHeader, JwsTyp } from "./contract.ts";

export type JwsErrorCode =
  "malformed" | "bad_alg" | "bad_typ" | "unknown_kid" | "bad_signature" | "expired";

export class JwsError extends Error {
  readonly code: JwsErrorCode;
  constructor(code: JwsErrorCode, message?: string) {
    super(message ?? code);
    this.name = "JwsError";
    this.code = code;
  }
}

/** Returns the JWS signing input `b64u(header).b64u(payload)` as a string. */
export function encodeJws(header: JwsHeader, payload: unknown): string {
  return `${b64uEncodeString(JSON.stringify(header))}.${b64uEncodeString(JSON.stringify(payload))}`;
}

export const signingInputBytes = (signingInput: string): Uint8Array => utf8Encode(signingInput);

export interface ParsedJws<T = unknown> {
  header: JwsHeader;
  payload: T;
  signingInput: string;
  signature: Uint8Array;
}

function parseJsonObject(b64: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(b64uDecodeString(b64));
  } catch {
    throw new JwsError("malformed");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new JwsError("malformed");
  return v as Record<string, unknown>;
}

/**
 * Parses a compact JWS. Does NOT verify the signature. Rejects malformed input, any alg other
 * than "EdDSA", and a typ not in `allowedTyps`.
 */
export function parseJws<T = unknown>(token: string, allowedTyps: readonly JwsTyp[]): ParsedJws<T> {
  if (typeof token !== "string") throw new JwsError("malformed");
  const parts = token.split(".");
  if (parts.length !== 3) throw new JwsError("malformed");
  const [h, p, s] = parts as [string, string, string];
  if (!h || !p || !s) throw new JwsError("malformed");
  const header = parseJsonObject(h);
  if (header.alg !== "EdDSA") throw new JwsError("bad_alg");
  if (typeof header.typ !== "string" || !allowedTyps.includes(header.typ as JwsTyp)) {
    throw new JwsError("bad_typ");
  }
  if (typeof header.kid !== "string" || header.kid === "") throw new JwsError("malformed");
  const payload = parseJsonObject(p) as T;
  let signature: Uint8Array;
  try {
    signature = b64uDecode(s);
  } catch {
    throw new JwsError("malformed");
  }
  if (signature.length !== 64) throw new JwsError("malformed");
  return {
    header: header as unknown as JwsHeader,
    payload,
    signingInput: `${h}.${p}`,
    signature,
  };
}

/** Throws `expired` when `exp` is present and `nowSec > exp + clockSkewSec`. */
export function checkExp(payload: unknown, nowSec: number, clockSkewSec: number): void {
  const exp = (payload as { exp?: unknown }).exp;
  if (exp === undefined) return;
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw new JwsError("malformed");
  if (nowSec > exp + clockSkewSec) throw new JwsError("expired");
}
