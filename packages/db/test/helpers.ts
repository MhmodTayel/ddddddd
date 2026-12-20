import { randomBytes } from "node:crypto";
import { deleteRoom } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import pg from "pg";
import type { NewRoom } from "../src/repos.ts";
import type { RoomRow } from "../src/snapshot.ts";

export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://flowgate:flowgate@localhost:5432/flowgate";
export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export const uid = (p: string) => `${p}-${randomBytes(4).toString("hex")}`;
export const newPool = () => new pg.Pool({ connectionString: DATABASE_URL, max: 4 });
export const newRedis = () => new Redis(REDIS_URL);

/** Review #127: archive the test tenant's rooms and delete their Redis keys on cleanup. */
export async function retireTenantRooms(pool: pg.Pool, redis: Redis, tenant: string) {
  const { rows } = await pool.query<{ id: string }>(
    "UPDATE room SET status = 'archived', updated_at = now() WHERE tenant_id = $1 AND status <> 'archived' RETURNING id",
    [tenant],
  );
  for (const r of rows) await deleteRoom(redis, r.id);
}

export function newRoom(over: Partial<NewRoom> & Pick<NewRoom, "id" | "tenantId">): NewRoom {
  const t0 = new Date(Date.now() + 600_000);
  return {
    displayNameEn: "Test",
    displayNameAr: "اختبار",
    prequeueStartAt: new Date(t0.getTime() - 60_000),
    startAt: t0,
    endAt: new Date(t0.getTime() + 3600_000),
    outflowPerMin: 600,
    targetUrlAllowlist: ["https://example.com/book/"],
    createdBy: "test",
    ...over,
  };
}

export function roomRow(over: Partial<RoomRow> = {}): RoomRow {
  return {
    id: "r1",
    tenantId: "t",
    displayNameEn: "R",
    displayNameAr: "ر",
    venueEn: null,
    venueAr: null,
    status: "draft",
    enabled: true,
    mode: "scheduled",
    prequeueStartAt: new Date("2030-01-01T09:55:00Z"),
    startAt: new Date("2030-01-01T10:00:00Z"),
    endAt: new Date("2030-01-01T14:00:00Z"),
    outflowPerMin: 600,
    tickMs: 1000,
    bucketBurstSec: 10,
    sessionValidityMin: 20,
    sessionMode: "f",
    queueNumberValiditySec: 600,
    maxRedirectsPerQid: 3,
    itemTtlSec: 86400,
    admissionTtlSec: 120,
    noshowComp: true,
    noshowAlpha: 0.5,
    noshowBeta: 0.5,
    identityPolicy: "none",
    captchaMode: "risk",
    captchaSiteKey: null,
    powEnabled: true,
    powDiff: 8,
    failPolicy: "closed",
    targetUrlAllowlist: ["https://tazkarti.com/book/"],
    afterRedirectUrl: null,
    layoutId: null,
    layoutPublishedVersion: null,
    defaultLocale: "ar",
    usersAheadCap: null,
    showUsersAhead: true,
    pollAfterSec: 15,
    singleUseAdmission: true,
    linkedRoomIds: [],
    messageEn: null,
    messageAr: null,
    safetyNet: null,
    version: 0,
    ...over,
  };
}
