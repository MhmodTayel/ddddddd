import { decryptSecret, encryptSecret } from "@flowgate/protocol/node";
import type pg from "pg";
import type { KekRing } from "./kek.ts";

export interface RekeyCounts {
  total: number;
  /** Already under the active KEK. */
  current: number;
  /** Re-encrypted (or, with `dryRun`, that would be). */
  rekeyed: number;
  /** Rows whose `kek_id` is not in the ring or that failed to decrypt; left untouched. */
  failed: number;
  failures: { roomId: string; reason: string }[];
}

/**
 * Re-encrypts every `room_secret` row that is not under the active KEK (runbook F11). One transaction
 * per row (`FOR UPDATE`), so a crash leaves each row either old or new, never half-written, and a
 * concurrent controller reading it sees one or the other (both decrypt while the ring holds both KEKs).
 * `dryRun` decrypts every candidate (proving the retired KEK works) but writes nothing.
 */
export async function rekeyRoomSecrets(
  pool: pg.Pool,
  ring: KekRing,
  opts: { dryRun?: boolean } = {},
): Promise<RekeyCounts> {
  const counts: RekeyCounts = { total: 0, current: 0, rekeyed: 0, failed: 0, failures: [] };
  const { rows } = await pool.query<{ room_id: string; kek_id: string }>(
    "SELECT room_id, kek_id FROM room_secret ORDER BY room_id",
  );
  counts.total = rows.length;
  for (const r of rows) {
    if (r.kek_id === ring.active.id) {
      counts.current++;
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const cur = await client.query<{ reveal_key_enc: string; kek_id: string }>(
        "SELECT reveal_key_enc, kek_id FROM room_secret WHERE room_id = $1 FOR UPDATE",
        [r.room_id],
      );
      const row = cur.rows[0];
      if (!row || row.kek_id === ring.active.id) {
        await client.query("ROLLBACK");
        counts.current += row ? 1 : 0;
        counts.total -= row ? 0 : 1;
        continue;
      }
      const old = ring.byId.get(row.kek_id);
      if (!old) throw new Error(`kek_id "${row.kek_id}" is not in the keyring`);
      const plain = decryptSecret(row.reveal_key_enc, old.key, r.room_id);
      if (opts.dryRun) {
        await client.query("ROLLBACK");
      } else {
        await client.query(
          "UPDATE room_secret SET reveal_key_enc = $2, kek_id = $3 WHERE room_id = $1",
          [r.room_id, encryptSecret(plain, ring.active.key, r.room_id), ring.active.id],
        );
        await client.query("COMMIT");
      }
      counts.rekeyed++;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      counts.failed++;
      counts.failures.push({ roomId: r.room_id, reason: (e as Error).message });
    } finally {
      client.release();
    }
  }
  return counts;
}
