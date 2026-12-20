import type { RepublishResult } from "@flowgate/protocol";
import type { Pool, PoolClient } from "pg";
import { issue, validationFailed } from "./errors.ts";

/** Runs `fn` in one transaction (BEGIN/COMMIT, ROLLBACK on error). */
export async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export const PAGE_SIZE = 50;

export const clampInt = (v: unknown, d: number, min: number, max: number): number => {
  const n = typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : d;
};

/** Cursors are opaque base64url JSON. Returns null for garbage. */
export const encodeCursor = (v: unknown): string =>
  Buffer.from(JSON.stringify(v)).toString("base64url");
export function decodeCursor<T>(c: string | undefined): T | null {
  if (!c) return null;
  try {
    return JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** `If-Match: "3"` (quotes optional, weak prefix tolerated) → 3; absent → null. */
export function parseIfMatch(h: string | undefined): number | null {
  if (h === undefined) return null;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(h.trim());
  if (!m) throw validationFailed([issue("If-Match", "invalid", 'expected "<revision>"')]);
  return Number(m[1]);
}

/** A change's result plus what happened to the rooms it republished (review #86, #117). */
export interface WithRepublish<T> {
  value: T;
  republish: RepublishResult;
}
