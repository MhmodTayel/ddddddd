import type { InviteListType, ValidationIssue } from "@flowgate/protocol";
import { t } from "../i18n/index.ts";
import { MAX_INVITE_BATCH } from "../lib/csv.ts";

export const INVITE_TYPES: readonly InviteListType[] = ["code", "token", "userId"];
export const INVITE_NAME_MAX = 80;
/** Pasted keys are 1..64 characters (codes are 10; Tazkarti user ids are short). */
export const INVITE_KEY_MAX = 64;

const err = (path: string, code: string, message: string): ValidationIssue => ({
  path,
  code,
  message,
  severity: "error",
});

/** `POST /rooms/:id/invite-lists` body check; paths are the request fields. */
export function validateInviteList(type: string, name: string): ValidationIssue[] {
  const V = t.invites.validation;
  const out: ValidationIssue[] = [];
  if (!INVITE_TYPES.includes(type as InviteListType)) out.push(err("type", "invalid", V.type));
  const n = name.trim();
  if (!n || n.length > INVITE_NAME_MAX) out.push(err("name", "range", V.name(INVITE_NAME_MAX)));
  return out;
}

/** A count for `generate` / `tokens`: whole number 1..50,000. */
export function validateCount(n: number | null, path = "count"): ValidationIssue[] {
  if (n === null || !Number.isInteger(n) || n < 1 || n > MAX_INVITE_BATCH) {
    return [err(path, "range", t.invites.validation.count(MAX_INVITE_BATCH))];
  }
  return [];
}

/** Imported keys: at least one, at most 50,000, each 1..64 characters without control characters. */
export function validateKeys(keys: readonly string[], path = "keys"): ValidationIssue[] {
  const V = t.invites.validation;
  if (keys.length === 0) return [err(path, "required", V.keysRequired)];
  if (keys.length > MAX_INVITE_BATCH) return [err(path, "range", V.keysTooMany(MAX_INVITE_BATCH))];
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  const bad = keys.find((k) => k.length > INVITE_KEY_MAX || /[\u0000-\u001f]/.test(k));
  return bad === undefined
    ? []
    : [err(path, "pattern", V.keyBad(bad.slice(0, 20), INVITE_KEY_MAX))];
}

/** Which request a list type takes: codes can be generated or imported, ids imported, tokens issued. */
export const listActions = (
  type: InviteListType,
): { generate: boolean; import: boolean; issue: boolean } => ({
  generate: type === "code",
  import: type === "code" || type === "userId",
  issue: type === "token",
});
