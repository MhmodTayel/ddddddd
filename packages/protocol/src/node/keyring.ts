import type { KeyObject } from "node:crypto";
import { randomBytes } from "node:crypto";
import { b64uDecode, b64uEncode } from "../base64url.ts";
import { type Ed25519Jwk, type Ed25519Key, ed25519FromSeed, publicJwk } from "./index.ts";

/** One entry of a `FLOWGATE_KEYS_<PURPOSE>` env value (see .env.example). */
export interface KeyringEntry {
  kid: string;
  seed: string; // base64url, 32 bytes
  status: "active" | "next" | "retired";
}

/** A signing keyring: exactly one active key signs; active + next + retired verify. */
export interface Keyring {
  active: Ed25519Key;
  verify: Map<string, KeyObject>;
  publicJwks: Ed25519Jwk[];
}

const KID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Parse and validate a keyring JSON string. Throws with a message naming the env variable. */
export function parseKeyring(json: string | undefined, name: string): Keyring {
  if (!json) throw new Error(`${name} is not set`);
  let entries: KeyringEntry[];
  try {
    entries = JSON.parse(json) as KeyringEntry[];
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
  if (!Array.isArray(entries) || entries.length === 0)
    throw new Error(`${name} must be a non-empty array`);
  const verify = new Map<string, KeyObject>();
  const publicJwks: Ed25519Jwk[] = [];
  let active: Ed25519Key | undefined;
  for (const e of entries) {
    if (!e || typeof e.kid !== "string" || !KID_RE.test(e.kid)) throw new Error(`${name}: bad kid`);
    if (!["active", "next", "retired"].includes(e.status))
      throw new Error(`${name}: bad status for ${e.kid}`);
    if (verify.has(e.kid)) throw new Error(`${name}: duplicate kid ${e.kid}`);
    const key = ed25519FromSeed(b64uDecode(e.seed), e.kid);
    verify.set(e.kid, key.publicKey);
    publicJwks.push(publicJwk(key));
    if (e.status === "active") {
      if (active) throw new Error(`${name}: more than one active key`);
      active = key;
    }
  }
  if (!active) throw new Error(`${name}: no active key`);
  return { active, verify, publicJwks };
}

/** New random keyring entry (for the keygen script and tests). */
export function newKeyringEntry(
  kid: string,
  status: KeyringEntry["status"] = "active",
): KeyringEntry {
  return { kid, seed: b64uEncode(randomBytes(32)), status };
}
