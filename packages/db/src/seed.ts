import { createHash, randomBytes } from "node:crypto";
import type { IntegrationRule } from "@flowgate/protocol";
import { b64uEncode } from "@flowgate/protocol";
import type { Keyring } from "@flowgate/protocol/node";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { publishIntegration, publishRoom } from "./publish.ts";
import {
  getIntegration,
  getRoom,
  insertIntegrationIfAbsent,
  insertRoomIfAbsent,
  upsertTenant,
} from "./repos.ts";

export interface SeedResult {
  roomCreated: boolean;
  integrationCreated: boolean;
  roomPublishedVersion: number | null;
  integrationPublishedVersion: number | null;
  /** Plaintext read key: only set on the run that created the integration. */
  readKey: string | null;
}

export const DEMO_RULES: IntegrationRule[] = [
  {
    name: "book",
    triggers: [
      {
        parts: [
          {
            validator: "path",
            operator: "starts-with",
            values: ["/book/"],
            negate: false,
            ignoreCase: true,
          },
        ],
        logic: "and",
      },
    ],
    action: { type: "queue", rid: "demo-final" },
  },
];

/** Idempotent dev seed: tenant, demo room, integration; publishes whatever is not yet published. */
export async function seedDev(
  pool: Pool,
  redis: Redis,
  snapshotKeyring: Keyring,
  now: Date = new Date(),
): Promise<SeedResult> {
  const actor = "seed:dev";
  await upsertTenant(pool, "tazkarti", "Tazkarti");
  const t0 = new Date(now.getTime() + 10 * 60_000);
  const roomCreated = await insertRoomIfAbsent(pool, {
    id: "demo-final",
    tenantId: "tazkarti",
    displayNameEn: "Demo Final",
    displayNameAr: "النهائي التجريبي",
    venueEn: "Cairo International Stadium",
    venueAr: "استاد القاهرة الدولي",
    prequeueStartAt: new Date(t0.getTime() - 5 * 60_000),
    startAt: t0,
    endAt: new Date(t0.getTime() + 4 * 3600_000),
    outflowPerMin: 600,
    targetUrlAllowlist: ["http://localhost:3000/"],
    createdBy: actor,
  });
  const readKey = b64uEncode(randomBytes(24));
  const integrationCreated = await insertIntegrationIfAbsent(pool, {
    id: "tz-web",
    tenantId: "tazkarti",
    name: "Tazkarti web",
    hmacKid: "tz-web-1",
    readKeyHash: createHash("sha256").update(readKey).digest("hex"),
    rules: DEMO_RULES,
    queueBaseUrl: "http://localhost:8080",
    cookieDomain: null,
  });

  const room = await getRoom(pool, "demo-final");
  let roomVersion: number | null = null;
  if (room && room.version === 0)
    roomVersion = (await publishRoom(pool, redis, room.id, actor)).version;
  const { rows } = await pool.query(
    "SELECT 1 FROM integration_config_version WHERE integration_id = 'tz-web' LIMIT 1",
  );
  let integVersion: number | null = null;
  if (rows.length === 0 && (await getIntegration(pool, "tz-web")))
    integVersion = (await publishIntegration(pool, "tz-web", actor, snapshotKeyring)).version;

  return {
    roomCreated,
    integrationCreated,
    roomPublishedVersion: roomVersion,
    integrationPublishedVersion: integVersion,
    readKey: integrationCreated ? readKey : null,
  };
}
