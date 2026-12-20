import { readFileSync } from "node:fs";
import {
  type AppAttestKeyRecord,
  type AppAttestStore,
  AppAttestVerifier,
  Attestor,
  PlayIntegrityVerifier,
  parseServiceAccount,
} from "@flowgate/attestation";
import type { ChallengeClaims, ChallengeRequest, RoomConfigSnapshot } from "@flowgate/protocol";
import type { Pool } from "pg";

type Env = Record<string, string | undefined>;

/** PostgreSQL `app_attest_key` (migration 0006). Used on the challenge path only, never enqueue/redeem. */
export class PgAppAttestStore implements AppAttestStore {
  constructor(private readonly pg: Pick<Pool, "query">) {}

  async insert(rec: AppAttestKeyRecord & { receipt: Uint8Array | null }): Promise<boolean> {
    const r = await this.pg.query(
      `INSERT INTO app_attest_key (key_id, public_key, sign_count, receipt)
       VALUES ($1, $2, $3, $4) ON CONFLICT (key_id) DO NOTHING`,
      [
        rec.keyId,
        Buffer.from(rec.publicKey),
        rec.signCount,
        rec.receipt ? Buffer.from(rec.receipt) : null,
      ],
    );
    return r.rowCount === 1;
  }

  async get(keyId: string): Promise<AppAttestKeyRecord | null> {
    const r = await this.pg.query<{ public_key: Buffer; sign_count: string }>(
      "SELECT public_key, sign_count FROM app_attest_key WHERE key_id = $1",
      [keyId],
    );
    const row = r.rows[0];
    return row ? { keyId, publicKey: row.public_key, signCount: Number(row.sign_count) } : null;
  }

  async advanceCounter(keyId: string, next: number): Promise<boolean> {
    const r = await this.pg.query(
      "UPDATE app_attest_key SET sign_count = $2 WHERE key_id = $1 AND sign_count < $2",
      [keyId, next],
    );
    return r.rowCount === 1;
  }
}

/** Service-account JSON: inline (starts with "{") or a file path. */
function readCredentials(v: string): string {
  return v.trimStart().startsWith("{") ? v : readFileSync(v, "utf8");
}

/**
 * Builds the attestor from the environment. Each platform is optional; a half-configured platform
 * is a startup error (fail fast), a missing one simply means "never attested" for that platform.
 *  - Android: PLAY_INTEGRITY_CREDENTIALS_JSON + PLAY_INTEGRITY_PACKAGE_NAME
 *  - iOS:     APP_ATTEST_APP_ID (`<TeamID>.<BundleID>`), APP_ATTEST_ENV (production | development)
 * Returns null when neither is configured.
 */
export function createAttestor(
  env: Env,
  pg: Pick<Pool, "query">,
  onError?: (e: unknown) => void,
): Attestor | null {
  const errors: string[] = [];
  const creds = env.PLAY_INTEGRITY_CREDENTIALS_JSON;
  const pkg = env.PLAY_INTEGRITY_PACKAGE_NAME;
  const appId = env.APP_ATTEST_APP_ID;
  const attestEnv = env.APP_ATTEST_ENV ?? "production";

  let playIntegrity: PlayIntegrityVerifier | null = null;
  if (creds || pkg) {
    try {
      if (!creds || !pkg)
        throw new Error(
          "PLAY_INTEGRITY_CREDENTIALS_JSON and PLAY_INTEGRITY_PACKAGE_NAME go together",
        );
      playIntegrity = new PlayIntegrityVerifier({
        credentials: parseServiceAccount(readCredentials(creds)),
        packageName: pkg,
      });
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  let appAttest: AppAttestVerifier | null = null;
  if (appId) {
    if (attestEnv !== "production" && attestEnv !== "development") {
      errors.push("APP_ATTEST_ENV must be production or development");
    } else if (!/^[A-Z0-9]{10}\..+/.test(appId)) {
      errors.push("APP_ATTEST_APP_ID must look like <TeamID>.<BundleID>");
    } else {
      appAttest = new AppAttestVerifier({
        appId,
        environment: attestEnv,
        store: new PgAppAttestStore(pg),
      });
    }
  }
  if (errors.length > 0)
    throw new Error(`Invalid attestation configuration:\n - ${errors.join("\n - ")}`);
  return playIntegrity || appAttest ? new Attestor({ playIntegrity, appAttest, onError }) : null;
}

export interface ChallengeTerms {
  diff: number;
  att?: "android" | "ios";
}

const basePowDiff = (rc: Pick<RoomConfigSnapshot, "pow">): number =>
  rc.pow.enabled ? rc.pow.diff : 0;

/**
 * Difficulty (and `att`) for a new challenge. An attestation is only looked at when it could lower
 * the difficulty; any failure falls back to the normal challenge.
 */
export async function challengeTerms(
  attestor: Attestor | null | undefined,
  rc: Pick<RoomConfigSnapshot, "pow" | "attestedPowDiff" | "rid">,
  body: ChallengeRequest | undefined,
  ipp: string,
): Promise<ChallengeTerms> {
  const base = basePowDiff(rc);
  const lower = rc.attestedPowDiff;
  const a = body?.attestation;
  if (!attestor || !a || lower === null || lower === undefined || lower >= base)
    return { diff: base };
  const platform = await attestor.verify(a, { rid: rc.rid, ipp });
  return platform ? { diff: lower, att: platform } : { diff: base };
}

/**
 * Difficulty enforced at enqueue. The challenge JWS is signed, so `ch.diff`/`ch.att` cannot be edited;
 * an `att` challenge is honoured only down to the room's CURRENT attested difficulty (never below),
 * every other challenge must meet the room's base difficulty.
 */
export function requiredDiff(
  ch: Pick<ChallengeClaims, "diff" | "att">,
  rc: Pick<RoomConfigSnapshot, "pow" | "attestedPowDiff">,
): number {
  const base = basePowDiff(rc);
  if (!ch.att) return Math.max(ch.diff, base);
  const floor = Math.min(rc.attestedPowDiff ?? base, base);
  return Math.max(ch.diff, floor);
}
