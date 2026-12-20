import { makePool } from "@flowgate/db";
import { type InviteClaims, JWS_TYP } from "@flowgate/protocol";
import { verifyJws } from "@flowgate/protocol/node";
import { roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateCode, inviteHash, normalizeCode } from "../src/invites/hash.ts";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let redis: Redis;
let pool: Pool;
beforeAll(async () => {
  api = await makeApi();
  redis = new Redis(api.cfg.redisUrl);
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  redis.disconnect();
  await pool.end();
});

const pepper = () => api.cfg.hashPepper as Uint8Array;
const END = new Date(Date.now() + 7_200_000);

async function mkRoom(over: Record<string, unknown> = {}): Promise<string> {
  const id = uid("inv");
  const r = await api.call(
    "POST",
    "/rooms",
    "roomEditor",
    roomBody(id, { access: "invite", ...over }),
  );
  expect(r.status).toBe(201);
  return id;
}
async function mkList(rid: string, type: "code" | "token" | "userId", name = "L") {
  const r = await api.call("POST", `/rooms/${rid}/invite-lists`, "roomEditor", { type, name });
  expect(r.status).toBe(201);
  return r.body as { id: string; entries: number; used: number; type: string };
}
const members = (rid: string) => redis.smembers(roomKeys(rid).invites);
const summaries = async (rid: string) =>
  (await api.call("GET", `/rooms/${rid}/invite-lists`, "operator")).body as {
    id: string;
    entries: number;
    used: number;
  }[];

describe("hash helpers", () => {
  it("inviteHash follows the contract formula", async () => {
    const { createHmac } = await import("node:crypto");
    const p = new Uint8Array(32).fill(7);
    const expected = createHmac("sha256", p).update("inv:r1:code:ABC", "utf8").digest("base64url");
    expect(inviteHash(p, "r1", "code", "ABC")).toBe(expected);
    expect(inviteHash(p, "r1", "userId", "ABC")).not.toBe(expected);
    expect(inviteHash(p, "r2", "code", "ABC")).not.toBe(expected);
  });
  it("normalizes codes and generates 10-char Crockford base32", () => {
    expect(normalizeCode("ab-12 cd")).toBe("AB12CD");
    for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(new Set(Array.from({ length: 500 }, generateCode)).size).toBe(500);
  });
});

describe("permissions and validation", () => {
  it("invites.read: operator, room_editor, admin; invites.write: room_editor, admin", async () => {
    const rid = await mkRoom();
    expect((await api.call("GET", `/rooms/${rid}/invite-lists`, "viewer")).status).toBe(403);
    expect((await api.call("GET", `/rooms/${rid}/invite-lists`, null)).status).toBe(401);
    expect((await api.call("GET", `/rooms/${rid}/invite-lists`, "operator")).status).toBe(200);
    expect(
      (
        await api.call("POST", `/rooms/${rid}/invite-lists`, "operator", {
          type: "code",
          name: "x",
        })
      ).status,
    ).toBe(403);
    expect(
      (await api.call("POST", `/rooms/${rid}/invite-lists`, "admin", { type: "code", name: "x" }))
        .status,
    ).toBe(201);
  });

  it("validates list creation and entry bodies; unknown ids are 404", async () => {
    const rid = await mkRoom();
    const post = (b: unknown) => api.call("POST", `/rooms/${rid}/invite-lists`, "roomEditor", b);
    expect((await post({ type: "email", name: "x" })).status).toBe(422);
    expect((await post({ type: "code", name: " " })).status).toBe(422);
    expect((await post({ type: "code", name: "x", extra: 1 })).status).toBe(422);
    expect(
      (
        await api.call("POST", "/rooms/nope-room/invite-lists", "roomEditor", {
          type: "code",
          name: "x",
        })
      ).status,
    ).toBe(404);
    const code = await mkList(rid, "code");
    const user = await mkList(rid, "userId");
    const tok = await mkList(rid, "token");
    const entries = (id: string, b: unknown) =>
      api.call("POST", `/invite-lists/${id}/entries`, "roomEditor", b);
    expect((await entries(code.id, {})).status).toBe(422);
    expect((await entries(code.id, { generate: 2, keys: ["a"] })).status).toBe(422);
    expect((await entries(code.id, { generate: 0 })).status).toBe(422);
    expect((await entries(code.id, { generate: 50_001 })).status).toBe(422);
    expect((await entries(code.id, { keys: ["a", 5] })).status).toBe(422);
    expect((await entries(code.id, { keys: ["- "] })).status).toBe(422);
    expect((await entries(code.id, { keys: [] })).status).toBe(422);
    expect((await entries(user.id, { generate: 3 })).status).toBe(422);
    expect((await entries(tok.id, { keys: ["a"] })).status).toBe(422);
    expect((await entries("999999999", { keys: ["a"] })).status).toBe(404);
    expect((await entries("abc", { keys: ["a"] })).status).toBe(404);
    const tokens = (id: string, b: unknown) =>
      api.call("POST", `/invite-lists/${id}/tokens`, "roomEditor", b);
    expect((await tokens(code.id, { count: 1 })).status).toBe(422);
    expect((await tokens(tok.id, { count: 0 })).status).toBe(422);
    expect((await tokens(tok.id, { count: 50_001 })).status).toBe(422);
    expect((await tokens(tok.id, { count: 1, exp: 1.5 })).status).toBe(422);
  });
});

describe("code and userId lists", () => {
  it("generates codes once, hashes them with the pepper, and syncs the Redis set in batches", async () => {
    const rid = await mkRoom();
    const list = await mkList(rid, "code", "presale");
    const r = await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      generate: 2500,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ added: 2500, duplicates: 0 });
    const raw: string[] = r.body.codes;
    expect(raw).toHaveLength(2500);
    expect(raw.every((c) => /^[0-9A-HJKMNP-TV-Z]{10}$/.test(c))).toBe(true);
    const set = new Set(await members(rid));
    expect(set.size).toBe(2500);
    for (const c of raw.slice(0, 50))
      expect(set.has(inviteHash(pepper(), rid, "code", c))).toBe(true);
    // the raw codes are never stored or returned again
    const { rows } = await pool.query(
      "SELECT key_hash FROM invite_entry WHERE list_id = $1 AND key_hash = ANY($2)",
      [list.id, raw.slice(0, 20)],
    );
    expect(rows).toHaveLength(0);
    const sums = await summaries(rid);
    expect(sums).toHaveLength(1);
    expect(sums[0]).toMatchObject({ entries: 2500, used: 0 });
    expect(JSON.stringify(sums)).not.toContain(raw[0] as string);
  });

  it("imports codes (normalized) and counts duplicates", async () => {
    const rid = await mkRoom();
    const list = await mkList(rid, "code");
    const r = await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      keys: ["ab-12 cd", "AB12CD", "x1y2", "X1-Y2"],
    });
    expect(r.body).toEqual({ added: 2, duplicates: 2 });
    expect(r.body.codes).toBeUndefined();
    const set = await members(rid);
    expect(set.sort()).toEqual(
      [
        inviteHash(pepper(), rid, "code", "AB12CD"),
        inviteHash(pepper(), rid, "code", "X1Y2"),
      ].sort(),
    );
    const again = await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      keys: ["ab12cd", "new1"],
    });
    expect(again.body).toEqual({ added: 1, duplicates: 1 });
  });

  it("userId lists hash the Tazkarti user id as given", async () => {
    const rid = await mkRoom();
    const list = await mkList(rid, "userId");
    const r = await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      keys: ["u-1", "u-2", "u-1"],
    });
    expect(r.body).toEqual({ added: 2, duplicates: 1 });
    expect(
      await redis.sismember(roomKeys(rid).invites, inviteHash(pepper(), rid, "userId", "u-1")),
    ).toBe(1);
    expect(
      await redis.sismember(roomKeys(rid).invites, inviteHash(pepper(), rid, "code", "u-1")),
    ).toBe(0);
  });
});

describe("token lists", () => {
  it("issues signed single-use links and registers their hashes", async () => {
    const rid = await mkRoom({
      schedule: {
        prequeueStartAt: null,
        startAt: new Date(Date.now() + 3_600_000).toISOString(),
        endAt: END.toISOString(),
        timezone: "Africa/Cairo",
      },
    });
    const list = await mkList(rid, "token", "vip");
    const r = await api.call("POST", `/invite-lists/${list.id}/tokens`, "roomEditor", { count: 3 });
    expect(r.status).toBe(200);
    const links: string[] = r.body.links;
    expect(links).toHaveLength(3);
    const keyring = api.cfg.inviteKeyring;
    if (!keyring) throw new Error("test config has an invite keyring");
    const set = new Set(await members(rid));
    expect(set.size).toBe(3);
    for (const link of links) {
      const u = new URL(link);
      expect(u.origin).toBe("https://queue.example.com");
      expect(u.searchParams.get("rid")).toBe(rid);
      const claims = verifyJws<InviteClaims>(u.searchParams.get("inv") as string, {
        typs: [JWS_TYP.invite],
        keys: keyring.verify,
      });
      expect(claims.rid).toBe(rid);
      expect(claims.exp).toBe(Math.floor(END.getTime() / 1000) + 86_400);
      expect(set.has(claims.ih)).toBe(true);
    }
    expect((await summaries(rid))[0]).toMatchObject({ entries: 3, used: 0 });
    // exp: custom, but never later than endAt + 1 day, and in the future
    const soon = Math.floor(Date.now() / 1000) + 600;
    const custom = await api.call("POST", `/invite-lists/${list.id}/tokens`, "roomEditor", {
      count: 1,
      exp: soon,
    });
    const c = new URL(custom.body.links[0]).searchParams.get("inv") as string;
    expect(verifyJws<InviteClaims>(c, { typs: [JWS_TYP.invite], keys: keyring.verify }).exp).toBe(
      soon,
    );
    const late = await api.call("POST", `/invite-lists/${list.id}/tokens`, "roomEditor", {
      count: 1,
      exp: Math.floor(END.getTime() / 1000) + 86_401,
    });
    expect(late.status).toBe(422);
    const past = await api.call("POST", `/invite-lists/${list.id}/tokens`, "roomEditor", {
      count: 1,
      exp: 100,
    });
    expect(past.status).toBe(422);
  });

  it("a room without endAt needs an explicit exp", async () => {
    const rid = await mkRoom({
      schedule: { prequeueStartAt: null, startAt: null, endAt: null, timezone: "Africa/Cairo" },
    });
    const list = await mkList(rid, "token");
    const r = await api.call("POST", `/invite-lists/${list.id}/tokens`, "roomEditor", { count: 1 });
    expect(r.status).toBe(422);
    expect(r.body.issues[0].path).toBe("exp");
    const ok = await api.call("POST", `/invite-lists/${list.id}/tokens`, "roomEditor", {
      count: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(ok.status).toBe(200);
  });
});

describe("used invites, publish rebuild and list deletion", () => {
  it("used = entries absent from the Redis set; a republish does not resurrect them", async () => {
    const rid = await mkRoom();
    const list = await mkList(rid, "code");
    const gen = await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      generate: 5,
    });
    const hashes = (gen.body.codes as string[]).map((c) => inviteHash(pepper(), rid, "code", c));
    expect((await api.call("POST", `/rooms/${rid}/publish`, "roomEditor")).status).toBe(200);
    expect((await members(rid)).length).toBe(6); // 5 invites + the "fully loaded" marker
    // entries younger than 30 s are never judged "used" (their SADD may be in flight): age them
    await pool.query(
      "UPDATE invite_entry SET created_at = now() - interval '5 minutes' WHERE list_id = $1",
      [list.id],
    );
    // the data plane consumes two invites
    await redis.srem(roomKeys(rid).invites, hashes[0] as string, hashes[1] as string);
    expect((await summaries(rid))[0]).toMatchObject({ entries: 5, used: 2 });
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM invite_entry WHERE list_id = $1 AND used_at IS NOT NULL",
      [list.id],
    );
    expect(rows[0].n).toBe(2); // backfilled
    // republish: used ones stay gone
    expect((await api.call("POST", `/rooms/${rid}/publish`, "roomEditor")).status).toBe(200);
    expect(await redis.sismember(roomKeys(rid).invites, hashes[0] as string)).toBe(0);
    expect(await redis.sismember(roomKeys(rid).invites, hashes[2] as string)).toBe(1);
    expect((await summaries(rid))[0]).toMatchObject({ entries: 5, used: 2 });
  });

  it("consumption between the last list read and a publish is backfilled by the publish", async () => {
    const rid = await mkRoom();
    const list = await mkList(rid, "userId");
    await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      keys: ["a", "b", "c"],
    });
    await api.call("POST", `/rooms/${rid}/publish`, "roomEditor");
    await pool.query(
      "UPDATE invite_entry SET created_at = now() - interval '5 minutes' WHERE list_id = $1",
      [list.id],
    );
    await redis.srem(roomKeys(rid).invites, inviteHash(pepper(), rid, "userId", "b"));
    await api.call("POST", `/rooms/${rid}/publish`, "roomEditor");
    expect(
      await redis.sismember(roomKeys(rid).invites, inviteHash(pepper(), rid, "userId", "b")),
    ).toBe(0);
    expect((await members(rid)).length).toBe(3); // a, c and the marker
  });

  it("publish rebuilds a lost set from invite_entry (unused only)", async () => {
    const rid = await mkRoom();
    const list = await mkList(rid, "code");
    await api.call("POST", `/invite-lists/${list.id}/entries`, "roomEditor", {
      keys: ["k1", "k2", "k3"],
    });
    await pool.query(
      "UPDATE invite_entry SET used_at = now() WHERE list_id = $1 AND key_hash = $2",
      [list.id, inviteHash(pepper(), rid, "code", "K2")],
    );
    await redis.del(roomKeys(rid).invites); // Redis lost its data
    await api.call("POST", `/rooms/${rid}/publish`, "roomEditor");
    const set = await members(rid);
    expect(set).toContain(inviteHash(pepper(), rid, "code", "K1"));
    expect(set).toContain(inviteHash(pepper(), rid, "code", "K3"));
    expect(set).not.toContain(inviteHash(pepper(), rid, "code", "K2"));
  });

  it("deleting a list removes its hashes, except ones another list still holds", async () => {
    const rid = await mkRoom();
    const a = await mkList(rid, "code", "A");
    const b = await mkList(rid, "code", "B");
    await api.call("POST", `/invite-lists/${a.id}/entries`, "roomEditor", {
      keys: ["only-a", "shared"],
    });
    await api.call("POST", `/invite-lists/${b.id}/entries`, "roomEditor", {
      keys: ["shared", "only-b"],
    });
    expect((await members(rid)).length).toBe(3);
    expect((await api.call("DELETE", `/invite-lists/${a.id}`, "operator")).status).toBe(403);
    const del = await api.call("DELETE", `/invite-lists/${a.id}`, "roomEditor");
    expect(del.status).toBe(204);
    const set = await members(rid);
    expect(set.sort()).toEqual(
      [
        inviteHash(pepper(), rid, "code", "SHARED"),
        inviteHash(pepper(), rid, "code", "ONLYB"),
      ].sort(),
    );
    expect((await summaries(rid)).map((s) => s.id)).toEqual([b.id]);
    expect((await api.call("DELETE", `/invite-lists/${a.id}`, "roomEditor")).status).toBe(404);
    expect(
      (await api.call("POST", `/invite-lists/${a.id}/entries`, "roomEditor", { keys: ["z"] }))
        .status,
    ).toBe(404);
  });
});

describe("audit", () => {
  it("audits every mutation and never logs raw codes or tokens", async () => {
    const rid = await mkRoom({
      schedule: {
        prequeueStartAt: null,
        startAt: null,
        endAt: END.toISOString(),
        timezone: "Africa/Cairo",
      },
    });
    const codes = await mkList(rid, "code");
    const toks = await mkList(rid, "token");
    const gen = await api.call("POST", `/invite-lists/${codes.id}/entries`, "roomEditor", {
      generate: 3,
    });
    await api.call("POST", `/invite-lists/${codes.id}/entries`, "roomEditor", {
      keys: ["secret-import-1"],
    });
    const issued = await api.call("POST", `/invite-lists/${toks.id}/tokens`, "roomEditor", {
      count: 2,
    });
    await api.call("DELETE", `/invite-lists/${codes.id}`, "roomEditor");
    const { rows } = await pool.query(
      "SELECT action, actor, after, before FROM audit_log WHERE entity = 'invite_list' AND entity_id = ANY($1) ORDER BY id",
      [[codes.id, toks.id]],
    );
    expect(rows.map((r) => r.action)).toEqual([
      "invite_list.create",
      "invite_list.create",
      "invite_list.entries.add",
      "invite_list.entries.add",
      "invite_list.tokens.issue",
      "invite_list.delete",
    ]);
    expect(rows.every((r) => r.actor === "rana")).toBe(true);
    const text = JSON.stringify(rows);
    for (const c of gen.body.codes as string[]) expect(text).not.toContain(c);
    expect(text).not.toContain("SECRET-IMPORT-1");
    expect(text.toLowerCase()).not.toContain("secret-import-1");
    for (const l of issued.body.links as string[])
      expect(text).not.toContain(new URL(l).searchParams.get("inv") as string);
  });
});
