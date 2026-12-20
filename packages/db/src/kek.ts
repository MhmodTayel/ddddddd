import { b64uDecode } from "@flowgate/protocol";

/** A key-encryption key for `room_secret` (AES-256, 32 bytes). */
export interface Kek {
  key: Uint8Array;
  id: string;
}

/** All KEKs the process may decrypt with, and the one used to encrypt new rows. */
export interface KekRing {
  active: Kek;
  byId: ReadonlyMap<string, Kek>;
}

const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export const ringOf = (active: Kek, retired: Kek[] = []): KekRing => ({
  active,
  byId: new Map([...retired, active].map((k) => [k.id, k])),
});

function parseKey(raw: unknown, label: string, errors: string[]): Uint8Array | null {
  try {
    if (typeof raw !== "string" || raw === "") throw new Error("not set");
    const key = b64uDecode(raw);
    if (key.length !== 32) throw new Error("must be 32 bytes (base64url)");
    return key;
  } catch (e) {
    errors.push(`${label}: ${(e as Error).message}`);
    return null;
  }
}

function parseKeks(json: string, errors: string[]): KekRing | null {
  let arr: unknown;
  try {
    arr = JSON.parse(json);
  } catch {
    errors.push("FLOWGATE_KEKS: not valid JSON");
    return null;
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    errors.push("FLOWGATE_KEKS: must be a non-empty JSON array of {id,key,status}");
    return null;
  }
  const keks: Kek[] = [];
  let active: Kek | null = null;
  let actives = 0;
  for (const [i, e] of arr.entries()) {
    const o = (e ?? {}) as Record<string, unknown>;
    const label = `FLOWGATE_KEKS[${i}]`;
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID_RE.test(id)) errors.push(`${label}.id: invalid (1-64 chars of A-Za-z0-9_.-)`);
    if (keks.some((k) => k.id === id)) errors.push(`${label}.id: duplicate "${id}"`);
    if (o.status !== "active" && o.status !== "retired") {
      errors.push(`${label}.status: must be "active" or "retired"`);
    }
    const key = parseKey(o.key, `${label}.key`, errors);
    if (!key) continue;
    const kek = { id, key };
    keks.push(kek);
    if (o.status === "active") {
      actives++;
      active = kek;
    }
  }
  if (actives !== 1)
    errors.push(`FLOWGATE_KEKS: exactly one entry must be active (found ${actives})`);
  if (errors.length > 0 || !active) return null;
  return { active, byId: new Map(keks.map((k) => [k.id, k])) };
}

/**
 * Fail-fast KEK keyring (runbook F11). `FLOWGATE_KEKS` (JSON `[{"id","key","status":"active"|"retired"}]`,
 * exactly one active) wins; otherwise the legacy `FLOWGATE_KEK` + `FLOWGATE_KEK_ID` pair is a ring of one.
 * Throws one error listing every problem.
 */
export function loadKekRing(env: NodeJS.ProcessEnv): KekRing {
  const errors: string[] = [];
  let ring: KekRing | null = null;
  if (env.FLOWGATE_KEKS) {
    ring = parseKeks(env.FLOWGATE_KEKS, errors);
  } else {
    const key = parseKey(env.FLOWGATE_KEK, "FLOWGATE_KEK", errors);
    const id = env.FLOWGATE_KEK_ID ?? "";
    if (!ID_RE.test(id)) {
      errors.push("FLOWGATE_KEK_ID: not set or invalid (1-64 chars of A-Za-z0-9_.-)");
    }
    if (key && errors.length === 0) ring = ringOf({ key, id });
  }
  if (!ring) throw new Error(`Invalid KEK configuration:\n - ${errors.join("\n - ")}`);
  return ring;
}
