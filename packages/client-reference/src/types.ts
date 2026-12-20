import type { ChallengeRequest } from "@flowgate/protocol";

/**
 * Secure storage: iOS Keychain / Android Keystore-backed (EncryptedSharedPreferences). The queue
 * ticket and the session token are bearer secrets: they must never go to plain files or logs.
 */
export interface SecureStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export class MemoryStorage implements SecureStorage {
  readonly map = new Map<string, string>();
  async get(key: string) {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.map.set(key, value);
  }
  async remove(key: string) {
    this.map.delete(key);
  }
}

/**
 * Produces the platform attestation bound to `nonce` (D19). Return `undefined` (or throw) to continue
 * without attestation: the visitor then solves the normal PoW.
 *  - Android: request a Play Integrity token with `setNonce(nonce)`.
 *  - iOS: `DCAppAttestService.generateAssertion(keyId, clientDataHash: SHA256(UTF8(nonce)))`.
 */
export type AttestationProvider = (ctx: {
  rid: string;
  nonce: string;
}) => Promise<ChallengeRequest["attestation"] | undefined>;

export type PowSolver = (nonce: string, diff: number) => Promise<string> | string;

export interface StoredTicket {
  /** The signed ticket (compact JWS). A bearer secret. */
  jws: string;
  qid: string;
  /** Epoch seconds (copy of the claim, for cheap expiry checks). */
  exp: number;
  /** Largest usersAhead seen (progress denominator), persisted across restarts. */
  initialAhead: number | null;
}
