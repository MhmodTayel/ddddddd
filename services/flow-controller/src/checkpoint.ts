import type { RoomPhase } from "@flowgate/protocol";
import type pg from "pg";

export interface Checkpoint {
  rid: string;
  epoch: number;
  theta: number;
  seqHwm: number;
  cohortN: number;
  admittedCohort: number;
  admittedSeq: number;
  phase: RoomPhase;
  /** Redis TIME of the tick (epoch ms). */
  atMs: number;
}

export interface CheckpointStore {
  write(c: Checkpoint): Promise<void>;
  latest(rid: string): Promise<Checkpoint | null>;
}

const UPSERT = `
INSERT INTO room_checkpoint_latest
  (room_id, epoch, theta, seq_hwm, cohort_n, admitted_cohort, admitted_seq, phase, at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9::double precision / 1000.0))
ON CONFLICT (room_id) DO UPDATE SET
  epoch = EXCLUDED.epoch, theta = EXCLUDED.theta, seq_hwm = EXCLUDED.seq_hwm,
  cohort_n = EXCLUDED.cohort_n, admitted_cohort = EXCLUDED.admitted_cohort,
  admitted_seq = EXCLUDED.admitted_seq, phase = EXCLUDED.phase, at = EXCLUDED.at`;

const INSERT = `
INSERT INTO room_checkpoint
  (room_id, epoch, theta, seq_hwm, cohort_n, admitted_cohort, admitted_seq, phase, at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9::double precision / 1000.0))
ON CONFLICT DO NOTHING`;

export class PgCheckpointStore implements CheckpointStore {
  constructor(private readonly pool: pg.Pool) {}

  async write(c: Checkpoint): Promise<void> {
    const args = [
      c.rid,
      c.epoch,
      c.theta,
      c.seqHwm,
      c.cohortN,
      c.admittedCohort,
      c.admittedSeq,
      c.phase,
      c.atMs,
    ];
    await this.pool.query(UPSERT, args);
    await this.pool.query(INSERT, args);
  }

  async latest(rid: string): Promise<Checkpoint | null> {
    const r = await this.pool.query(
      `SELECT epoch::text, theta::text, seq_hwm::text, cohort_n::text, admitted_cohort::text,
              admitted_seq::text, phase, (extract(epoch from at) * 1000)::bigint::text AS at_ms
         FROM room_checkpoint_latest WHERE room_id = $1`,
      [rid],
    );
    const row = r.rows[0] as Record<string, string> | undefined;
    if (!row) return null;
    return {
      rid,
      epoch: Number(row.epoch),
      theta: Number(row.theta),
      seqHwm: Number(row.seq_hwm),
      cohortN: Number(row.cohort_n),
      admittedCohort: Number(row.admitted_cohort),
      admittedSeq: Number(row.admitted_seq),
      phase: row.phase as RoomPhase,
      atMs: Number(row.at_ms),
    };
  }
}
