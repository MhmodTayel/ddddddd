import { createHash } from "node:crypto";
import { b64uEncode } from "@flowgate/protocol";

/** Scope used for iOS key registration, which is not tied to a room. Cannot collide with a room id. */
export const REGISTER_SCOPE = "~register";

export const BINDING_PERIOD_SEC = 60;

/**
 * Request binding (D19). `scope` is the room id (or REGISTER_SCOPE), `ipp` the caller's IP-prefix
 * hash (the `ipp` claim of challenges), `minute` = floor(epochSeconds / 60).
 *
 *   nonce = base64url( sha256( scope "\n" ipp "\n" minute ) )      (UTF-8, decimal minute)
 *
 * The app cannot compute `ipp` (it is a pepper-keyed HMAC), so the Front API hands the nonce out
 * (`GET /v1/attest/nonce`) and the app passes it to Play Integrity (`setNonce`) or hashes it into the
 * App Attest `clientData`. A nonce is accepted for the minute it was issued and the one after.
 */
export function bindingNonce(scope: string, ipp: string, minute: number): string {
  return b64uEncode(createHash("sha256").update(`${scope}\n${ipp}\n${minute}`, "utf8").digest());
}

export const minuteOf = (nowMs: number): number => Math.floor(nowMs / 1000 / BINDING_PERIOD_SEC);

/** Nonces acceptable right now: this minute's and the previous minute's. */
export function acceptableNonces(scope: string, ipp: string, nowMs: number): string[] {
  const m = minuteOf(nowMs);
  return [bindingNonce(scope, ipp, m), bindingNonce(scope, ipp, m - 1)];
}
