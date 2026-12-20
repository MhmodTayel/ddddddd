import type { Kek, KekRing } from "@flowgate/db";
import type { RoomConfigSnapshot } from "@flowgate/protocol";
import { b64uDecode, b64uEncode } from "@flowgate/protocol";
import { decryptSecret, encryptSecret, generateRevealKey } from "@flowgate/protocol/node";
import { CONFIG_CHANNEL, roomKeys } from "@flowgate/redis-scripts";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Logger } from "pino";

export type { Kek, KekRing };

interface SecretRow {
  reveal_key_enc: string;
  kek_id: string;
}

async function readRevealKey(pool: pg.Pool, rid: string, ring: KekRing): Promise<string | null> {
  const { rows } = await pool.query<SecretRow>(
    "SELECT reveal_key_enc, kek_id FROM room_secret WHERE room_id = $1",
    [rid],
  );
  const row = rows[0];
  if (!row) return null;
  const kek = ring.byId.get(row.kek_id);
  if (!kek) {
    throw new Error(
      `room_secret for ${rid} is encrypted under kek_id "${row.kek_id}", which is not in the KEK keyring (known: ${[...ring.byId.keys()].join(", ")})`,
    );
  }
  // A wrong KEK throws here: never fall back to generating a new key.
  return b64uEncode(decryptSecret(row.reveal_key_enc, kek.key, rid));
}

/**
 * The room's reveal key, durable across a Redis loss (finding #40). PostgreSQL is the source of truth:
 * 1. load it from `room_secret`;
 * 2. if absent, insert one (the key already in Redis when there is one, so rooms created before this
 *    table existed keep their issued tickets; otherwise a fresh key) with `ON CONFLICT DO NOTHING`,
 *    then SELECT, so two racing controllers converge on the winner's key;
 * 3. write it to Redis when Redis has no key or a different one (logged loudly).
 * Decrypts with whichever KEK the row's `kek_id` names (keyring, runbook F11); new rows use the active KEK.
 * Never generates a key when PostgreSQL already has one.
 */
export async function ensureRevealKey(
  pool: pg.Pool,
  redis: Redis,
  rid: string,
  ring: KekRing,
  log: Logger,
): Promise<string> {
  const reveal = roomKeys(rid).reveal;
  let key = await readRevealKey(pool, rid, ring);
  if (key === null) {
    const candidate = (await redis.get(reveal)) ?? generateRevealKey();
    await pool.query(
      `INSERT INTO room_secret (room_id, reveal_key_enc, kek_id) VALUES ($1,$2,$3)
       ON CONFLICT (room_id) DO NOTHING`,
      [rid, encryptSecret(b64uDecode(candidate), ring.active.key, rid), ring.active.id],
    );
    key = await readRevealKey(pool, rid, ring);
    if (key === null) throw new Error(`room_secret for ${rid} missing right after insert`);
  }
  const inRedis = await redis.get(reveal);
  if (inRedis !== key) {
    if (inRedis !== null) {
      log.error(
        { rid },
        "REVEAL KEY IN REDIS DIFFERS FROM POSTGRESQL: overwriting with the PostgreSQL value",
      );
    } else {
      log.info({ rid }, "reveal key restored into Redis from PostgreSQL");
    }
    await redis.set(reveal, key);
  }
  return key;
}

/**
 * When the room's `config` key is missing in Redis (flushed or a fresh replica), restore it from the
 * latest `room_config_version` and announce it, like `republishRoom` (finding #41). Returns whether
 * a config was restored.
 */
export async function restoreConfigIfMissing(
  pool: pg.Pool,
  redis: Redis,
  rid: string,
  log: Logger,
): Promise<boolean> {
  const configKey = roomKeys(rid).config;
  if (await redis.exists(configKey)) return false;
  const { rows } = await pool.query<{ version: number; snapshot: RoomConfigSnapshot }>(
    `SELECT version, snapshot FROM room_config_version
      WHERE room_id = $1 ORDER BY version DESC LIMIT 1`,
    [rid],
  );
  const row = rows[0];
  if (!row) return false;
  // NX: never clobber a config the control plane published in the meantime.
  const set = await redis.set(configKey, JSON.stringify(row.snapshot), "NX");
  if (set !== "OK") return false;
  await redis.publish(CONFIG_CHANNEL, rid);
  log.warn({ rid, version: row.version }, "room config missing in Redis: restored from PostgreSQL");
  return true;
}
