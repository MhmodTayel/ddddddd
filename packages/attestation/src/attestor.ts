import type { ChallengeRequest } from "@flowgate/protocol";
import type { AppAttestResult, AppAttestVerifier } from "./appAttest.ts";
import { acceptableNonces, REGISTER_SCOPE } from "./binding.ts";
import type { PlayIntegrityVerifier } from "./playIntegrity.ts";

export type Attestation = NonNullable<ChallengeRequest["attestation"]>;

export interface AttestorOptions {
  playIntegrity?: PlayIntegrityVerifier | null;
  appAttest?: AppAttestVerifier | null;
  /** Bounds concurrent verifications (external calls / DB); excess requests are "not attested". Default 64. */
  maxInFlight?: number;
  now?: () => number;
  onError?: (e: unknown) => void;
}

export interface AttestContext {
  rid: string;
  ipp: string;
}

/**
 * Challenge-time attestation, platform-neutral. `verify` NEVER throws and never rejects the visitor:
 * any failure (bad token, Google/DB outage, timeout, over capacity, platform not configured) yields
 * `null` = "not attested", and the caller issues a normal PoW challenge.
 */
export class Attestor {
  private inFlight = 0;
  private readonly max: number;
  private readonly now: () => number;

  constructor(private readonly o: AttestorOptions) {
    this.max = o.maxInFlight ?? 64;
    this.now = o.now ?? Date.now;
  }

  get enabled(): boolean {
    return Boolean(this.o.playIntegrity || this.o.appAttest);
  }

  async verify(a: Attestation, ctx: AttestContext): Promise<"android" | "ios" | null> {
    if (this.inFlight >= this.max) return null;
    this.inFlight++;
    try {
      const nonces = acceptableNonces(ctx.rid, ctx.ipp, this.now());
      if (a.platform === "android" && this.o.playIntegrity) {
        return (await this.o.playIntegrity.verify(a.token, nonces)).ok ? "android" : null;
      }
      if (a.platform === "ios" && this.o.appAttest && a.keyId) {
        const r = await this.o.appAttest.verifyAssertion({
          keyId: a.keyId,
          assertion: a.token,
          acceptableChallenges: nonces,
        });
        return r.ok ? "ios" : null;
      }
      return null;
    } catch (e) {
      this.o.onError?.(e);
      return null;
    } finally {
      this.inFlight--;
    }
  }

  /** Registration helper: the challenge must be one of the nonces issued for this caller. */
  async register(
    req: { keyId: string; attestation: string; challenge: string },
    ipp: string,
  ): Promise<AppAttestResult> {
    const app = this.o.appAttest;
    if (!app || this.inFlight >= this.max) return { ok: false, reason: "unavailable" };
    if (!acceptableNonces(REGISTER_SCOPE, ipp, this.now()).includes(req.challenge)) {
      return { ok: false, reason: "bad_challenge" };
    }
    this.inFlight++;
    try {
      return await app.register(req);
    } catch (e) {
      this.o.onError?.(e);
      return { ok: false, reason: "unavailable" };
    } finally {
      this.inFlight--;
    }
  }
}
