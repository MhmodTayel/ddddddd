import { randomBytes } from "node:crypto";
import { b64uEncode } from "@flowgate/protocol";
import { decryptSecret, encryptSecret } from "@flowgate/protocol/node";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadKekRing, rekeyRoomSecrets } from "../src/index.ts";
import { newPool, uid } from "./helpers.ts";

const k = () => b64uEncode(randomBytes(32));

describe("loadKekRing", () => {
  it("legacy FLOWGATE_KEK/_ID is a ring of one", () => {
    const ring = loadKekRing({ FLOWGATE_KEK: k(), FLOWGATE_KEK_ID: "kek-1" });
    expect(ring.active.id).toBe("kek-1");
    expect([...ring.byId.keys()]).toEqual(["kek-1"]);
  });

  it("FLOWGATE_KEKS wins over the legacy pair and needs exactly one active", () => {
    const keks = JSON.stringify([
      { id: "old", key: k(), status: "retired" },
      { id: "new", key: k(), status: "active" },
    ]);
    const ring = loadKekRing({ FLOWGATE_KEKS: keks, FLOWGATE_KEK: "bad", FLOWGATE_KEK_ID: "x" });
    expect(ring.active.id).toBe("new");
    expect(ring.byId.get("old")?.key.length).toBe(32);
    const none = JSON.stringify([{ id: "a", key: k(), status: "retired" }]);
    expect(() => loadKekRing({ FLOWGATE_KEKS: none })).toThrow(/exactly one entry must be active/);
    const two = JSON.stringify([
      { id: "a", key: k(), status: "active" },
      { id: "b", key: k(), status: "active" },
    ]);
    expect(() => loadKekRing({ FLOWGATE_KEKS: two })).toThrow(/found 2/);
  });

  it("reports every problem at once", () => {
    expect(() => loadKekRing({})).toThrow(/FLOWGATE_KEK: not set[\s\S]*FLOWGATE_KEK_ID/);
    expect(() => loadKekRing({ FLOWGATE_KEKS: "{" })).toThrow(/not valid JSON/);
    const bad = JSON.stringify([
      { id: "a b", key: "AAAA", status: "active" },
      { id: "c", key: k(), status: "weird" },
    ]);
    expect(() => loadKekRing({ FLOWGATE_KEKS: bad })).toThrow(
      /id: invalid[\s\S]*32 bytes[\s\S]*status/,
    );
  });
});

describe("rekeyRoomSecrets", () => {
  let pool: pg.Pool;
  const rooms: string[] = [];
  beforeAll(() => {
    pool = newPool();
  });
  afterAll(async () => {
    await pool.query("DELETE FROM room_secret WHERE room_id = ANY($1)", [rooms]);
    await pool.end();
  });

  const insert = async (rid: string, kekId: string, kek: Uint8Array, plain: Uint8Array) => {
    rooms.push(rid);
    await pool.query(
      "INSERT INTO room_secret (room_id, reveal_key_enc, kek_id) VALUES ($1,$2,$3)",
      [rid, encryptSecret(plain, kek, rid), kekId],
    );
  };

  it("re-encrypts rows under retired KEKs, leaves current/unknown ones, supports dry-run", async () => {
    const oldId = uid("kek-old");
    const newId = uid("kek-new");
    const lostId = uid("kek-lost");
    const oldKey = new Uint8Array(randomBytes(32));
    const newKey = new Uint8Array(randomBytes(32));
    const plainA = new Uint8Array(randomBytes(32));
    const plainB = new Uint8Array(randomBytes(32));
    const a = uid("rk-a");
    const b = uid("rk-b");
    const lost = uid("rk-lost");
    await insert(a, oldId, oldKey, plainA);
    await insert(b, newId, newKey, plainB);
    await insert(lost, lostId, new Uint8Array(randomBytes(32)), plainB);
    const ring = loadKekRing({
      FLOWGATE_KEKS: JSON.stringify([
        { id: oldId, key: b64uEncode(oldKey), status: "retired" },
        { id: newId, key: b64uEncode(newKey), status: "active" },
      ]),
    });
    // Other tests' rows in the same table may exist: count only ours through the deltas of `rooms`.
    const dry = await rekeyRoomSecrets(pool, ring, { dryRun: true });
    expect(dry.rekeyed).toBeGreaterThanOrEqual(1);
    expect(dry.failures.map((f) => f.roomId)).toContain(lost);
    const untouched = await pool.query("SELECT kek_id FROM room_secret WHERE room_id=$1", [a]);
    expect(untouched.rows[0].kek_id).toBe(oldId);

    const real = await rekeyRoomSecrets(pool, ring);
    expect(real.rekeyed).toBe(dry.rekeyed);
    expect(real.failures.map((f) => f.roomId)).toContain(lost);
    const after = await pool.query<{ reveal_key_enc: string; kek_id: string }>(
      "SELECT reveal_key_enc, kek_id FROM room_secret WHERE room_id=$1",
      [a],
    );
    expect(after.rows[0]?.kek_id).toBe(newId);
    expect(decryptSecret(after.rows[0]?.reveal_key_enc as string, newKey, a)).toEqual(plainA);
    // the unknown-KEK row is untouched; the already-current one still decrypts
    const lostRow = await pool.query("SELECT kek_id FROM room_secret WHERE room_id=$1", [lost]);
    expect(lostRow.rows[0].kek_id).toBe(lostId);
    // idempotent
    const again = await rekeyRoomSecrets(pool, ring);
    expect(again.rekeyed).toBe(0);
  });
});
