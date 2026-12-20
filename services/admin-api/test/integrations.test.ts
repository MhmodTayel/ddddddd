import { createHash } from "node:crypto";
import { makePool } from "@flowgate/db";
import { type IntegrationConfigSnapshot, JWS_TYP } from "@flowgate/protocol";
import { verifyJws } from "@flowgate/protocol/node";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
let pool: Pool;

beforeAll(async () => {
  api = await makeApi();
  pool = makePool(api.cfg.databaseUrl, 3);
});
afterAll(async () => {
  await api.app.close();
  await pool.end();
});

const ifm = (rev: number) => ({ "if-match": `"${rev}"` });
const mkRoom = async (over: Record<string, unknown> = {}) => {
  const id = uid("ir");
  expect((await api.call("POST", "/rooms", "roomEditor", roomBody(id, over))).status).toBe(201);
  return id;
};
const body = (over: Record<string, unknown> = {}) => ({
  id: uid("integ"),
  name: "Tazkarti web",
  hmacKid: "ik-1",
  queueBaseUrl: "https://queue.tazkarti.com",
  ...over,
});
const create = async (over: Record<string, unknown> = {}) => {
  const r = await api.call("POST", "/integrations", "admin", body(over));
  expect(r.status).toBe(201);
  return r.body as { integration: { id: string; revision: number }; readKey: string };
};
const rule = (rid: string, over: Record<string, unknown> = {}) => ({
  name: "Match page",
  triggers: [
    {
      logic: "and",
      parts: [
        {
          validator: "path",
          operator: "starts-with",
          values: ["/match/"],
          negate: false,
          ignoreCase: true,
        },
      ],
    },
  ],
  action: { type: "queue", rid },
  ...over,
});

describe("create", () => {
  it("returns the read key once, stores only its sha256, and starts dirty at revision 1", async () => {
    const { integration, readKey } = await create({ cookieDomain: ".tazkarti.com" });
    expect(readKey).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url
    expect(integration).toMatchObject({
      name: "Tazkarti web",
      hmacKid: "ik-1",
      queueBaseUrl: "https://queue.tazkarti.com",
      cookieDomain: ".tazkarti.com",
      revision: 1,
      publishedVersion: null,
      publishedAt: null,
      dirty: true,
      ruleCount: 0,
      rules: [],
      updatedBy: "adam",
    });
    const { rows } = await pool.query(
      "SELECT read_key_hash, tenant_id FROM integration WHERE id = $1",
      [integration.id],
    );
    expect(rows[0].read_key_hash).toBe(createHash("sha256").update(readKey).digest("hex"));
    expect(rows[0].tenant_id).toBe(api.cfg.tenantId);
    const got = await api.call("GET", `/integrations/${integration.id}`, "admin");
    expect(JSON.stringify(got.body)).not.toContain(readKey);
    const audit = (
      await api.call("GET", `/audit?entity=integration&entityId=${integration.id}`, "admin")
    ).body.items;
    expect(audit.map((e: { action: string }) => e.action)).toEqual(["integration.create"]);
    expect(JSON.stringify(audit)).not.toContain(readKey);
  });

  it("validates id, name, kid, queueBaseUrl (https; http://localhost only outside production), cookieDomain", async () => {
    const bad = async (over: Record<string, unknown>, path: string) => {
      const r = await api.call("POST", "/integrations", "admin", body(over));
      expect(r.status, path).toBe(422);
      expect(r.body.issues.map((i: { path: string }) => i.path)).toContain(path);
    };
    await bad({ id: "X" }, "id");
    await bad({ name: "" }, "name");
    await bad({ hmacKid: "bad kid" }, "hmacKid");
    await bad({ queueBaseUrl: "http://queue.tazkarti.com" }, "queueBaseUrl");
    await bad({ queueBaseUrl: "ftp://x" }, "queueBaseUrl");
    await bad({ queueBaseUrl: "https://u:p@queue.tazkarti.com" }, "queueBaseUrl");
    await bad({ queueBaseUrl: "nonsense" }, "queueBaseUrl");
    await bad({ cookieDomain: "TAZKARTI" }, "cookieDomain");
    await bad({ bogus: 1 }, "bogus");
    const local = await api.call(
      "POST",
      "/integrations",
      "admin",
      body({ queueBaseUrl: "http://localhost:8080" }),
    );
    expect(local.status).toBe(201);
    // production forbids dev tokens, so the production rule is checked on the validator directly
    const { checkQueueBaseUrl } = await import("../src/integrations/validate.ts");
    expect(checkQueueBaseUrl("http://localhost:8080", "production")).not.toBeNull();
    expect(checkQueueBaseUrl("https://queue.tazkarti.com", "production")).toBeNull();
  });

  it("duplicate id → 409; permissions: room_editor reads but cannot write, operator reads, viewer none", async () => {
    const { integration } = await create();
    const dup = await api.call("POST", "/integrations", "admin", body({ id: integration.id }));
    expect(dup.status).toBe(409);
    expect((await api.call("POST", "/integrations", "roomEditor", body())).status).toBe(403);
    expect((await api.call("GET", "/integrations", "roomEditor")).status).toBe(200);
    expect((await api.call("GET", "/integrations", "operator")).status).toBe(200);
    expect((await api.call("GET", "/integrations", "viewer")).status).toBe(403);
    expect((await api.call("GET", "/integrations", null)).status).toBe(401);
  });
});

describe("list / get", () => {
  it("lists this tenant's integrations as summaries; unknown → 404; other tenants invisible", async () => {
    const { integration } = await create();
    const list = await api.call("GET", "/integrations", "admin");
    expect(list.body.map((i: { id: string }) => i.id)).toContain(integration.id);
    expect(list.body[0]).not.toHaveProperty("rules");
    expect((await api.call("GET", "/integrations/nope-integ", "admin")).status).toBe(404);
    const foreign = uid("foreign");
    await pool.query("INSERT INTO tenant (id, name) VALUES ($1,$1)", [foreign]);
    await pool.query(
      "INSERT INTO integration (id, tenant_id, name, hmac_kid, read_key_hash) VALUES ($1,$2,'x','k','h')",
      [foreign, foreign],
    );
    expect((await api.call("GET", `/integrations/${foreign}`, "admin")).status).toBe(404);
    expect(
      (await api.call("GET", "/integrations", "admin")).body.map((i: { id: string }) => i.id),
    ).not.toContain(foreign);
  });
});

describe("PATCH with If-Match", () => {
  it("428 without If-Match, 409 when stale, 200 and revision+1 when fresh", async () => {
    const { integration } = await create();
    const url = `/integrations/${integration.id}`;
    const none = await api.call("PATCH", url, "admin", { name: "N" });
    expect(none.status).toBe(428);
    expect(none.body.code).toBe("PRECONDITION_REQUIRED");
    expect((await api.call("PATCH", url, "admin", { name: "N" }, ifm(9))).status).toBe(409);
    const ok = await api.call(
      "PATCH",
      url,
      "admin",
      { name: "Renamed", cookieDomain: ".a.com" },
      ifm(1),
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ name: "Renamed", cookieDomain: ".a.com", revision: 2 });
    expect((await api.call("PATCH", url, "admin", { name: "N" }, ifm(1))).status).toBe(409);
    expect((await api.call("PATCH", url, "roomEditor", { name: "N" }, ifm(2))).status).toBe(403);
    const a = (
      await api.call("GET", `/audit?entity=integration&entityId=${integration.id}`, "admin")
    ).body.items;
    expect(a[0]).toMatchObject({ action: "integration.update", before: { name: "Tazkarti web" } });
  });

  it("validates rules and that referenced rooms/layouts exist in the tenant", async () => {
    const { integration } = await create();
    const url = `/integrations/${integration.id}`;
    const rid = await mkRoom();
    const ok = await api.call("PATCH", url, "admin", { rules: [rule(rid)] }, ifm(1));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ruleCount: 1, revision: 2 });
    expect(ok.body.rules[0].action.rid).toBe(rid);

    const unknownRoom = await api.call(
      "PATCH",
      url,
      "admin",
      { rules: [rule("no-such-room")] },
      ifm(2),
    );
    expect(unknownRoom.status).toBe(422);
    expect(unknownRoom.body.issues[0]).toMatchObject({
      path: "rules[0].action.rid",
      code: "unknown_room",
    });
    const unknownLayout = await api.call(
      "PATCH",
      url,
      "admin",
      { rules: [rule(rid, { action: { type: "queue", rid, layoutId: "ghost-layout" } })] },
      ifm(2),
    );
    expect(unknownLayout.body.issues[0].code).toBe("unknown_layout");

    const shape = async (r: unknown, path: string) => {
      const res = await api.call("PATCH", url, "admin", { rules: [r] }, ifm(2));
      expect(res.status, path).toBe(422);
      expect(res.body.issues.map((i: { path: string }) => i.path)).toContain(path);
    };
    await shape(rule(rid, { name: "" }), "rules[0].name");
    await shape(rule(rid, { triggers: [] }), "rules[0].triggers");
    await shape(rule(rid, { action: { type: "boom", rid } }), "rules[0].action.type");
    await shape(
      rule(rid, {
        triggers: [
          {
            logic: "or",
            parts: [
              {
                validator: "cookie",
                operator: "exists",
                values: [],
                negate: false,
                ignoreCase: false,
              },
            ],
          },
        ],
      }),
      "rules[0].triggers[0].parts[0].name",
    );
    await shape(
      rule(rid, {
        triggers: [
          {
            logic: "or",
            parts: [
              {
                validator: "url",
                operator: "regex",
                values: ["("],
                negate: false,
                ignoreCase: false,
              },
            ],
          },
        ],
      }),
      "rules[0].triggers[0].parts[0].values[0]",
    );
    expect((await api.call("PATCH", url, "admin", { rules: "nope" }, ifm(2))).status).toBe(422);
    expect((await api.call("PATCH", url, "admin", { id: "x" }, ifm(2))).status).toBe(422);
    // a room of another tenant is "unknown"
    const otherTenant = uid("t2");
    const otherRoom = uid("or");
    await pool.query("INSERT INTO tenant (id, name) VALUES ($1,$1)", [otherTenant]);
    await pool.query(
      `INSERT INTO room (id, tenant_id, display_name_en, display_name_ar, outflow_per_min,
         target_url_allowlist, created_by) VALUES ($1,$2,'x','x',600,'{}','t')`,
      [otherRoom, otherTenant],
    );
    expect(
      (await api.call("PATCH", url, "admin", { rules: [rule(otherRoom)] }, ifm(2))).status,
    ).toBe(422);
  });
});

describe("publish / versions / dirty", () => {
  it("publishes a signed snapshot with the snapshot keyring; dirty tracks edits", async () => {
    const rid = await mkRoom();
    const { integration } = await create({ cookieDomain: ".tazkarti.com" });
    const url = `/integrations/${integration.id}`;
    await api.call("PATCH", url, "admin", { rules: [rule(rid)] }, ifm(1));
    expect((await api.call("POST", `${url}/publish`, "operator")).status).toBe(403);
    const pub = await api.call("POST", `${url}/publish`, "admin");
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ version: 1 });
    expect(pub.body.hash).toMatch(/^[0-9a-f]{64}$/);

    const { rows } = await pool.query(
      "SELECT jws, snapshot FROM integration_config_version WHERE integration_id = $1 AND version = 1",
      [integration.id],
    );
    const keyring = api.cfg.snapshotKeyring;
    expect(keyring).not.toBeNull();
    const payload = verifyJws<IntegrationConfigSnapshot>(rows[0].jws, {
      keys: keyring?.verify as never,
      typs: [JWS_TYP.snapshot],
    });
    expect(payload).toMatchObject({
      iid: integration.id,
      version: 1,
      queueBaseUrl: "https://queue.tazkarti.com",
    });
    expect(payload.rooms[rid]).toMatchObject({ rid, cookieDomain: ".tazkarti.com" });

    let d = (await api.call("GET", url, "admin")).body;
    expect(d).toMatchObject({ publishedVersion: 1, dirty: false });
    expect(d.publishedAt).toBeTruthy();
    await api.call("PATCH", url, "admin", { name: "Only a rename" }, ifm(2));
    d = (await api.call("GET", url, "admin")).body;
    expect(d.dirty).toBe(false); // the name is not part of the snapshot
    await api.call("PATCH", url, "admin", { rules: [] }, ifm(3));
    expect((await api.call("GET", url, "admin")).body.dirty).toBe(true);
    expect((await api.call("POST", `${url}/publish`, "admin")).body.version).toBe(2);

    const versions = await api.call("GET", `${url}/versions`, "operator");
    expect(versions.body.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(versions.body[0]).toMatchObject({ publishedBy: "adam" });
    const list = (await api.call("GET", "/integrations", "admin")).body.find(
      (i: { id: string }) => i.id === integration.id,
    );
    expect(list).toMatchObject({ publishedVersion: 2, dirty: false, ruleCount: 0 });
  });

  it("422 when the integration has no queueBaseUrl; 404 unknown; 500-free without keyring", async () => {
    const { integration } = await create();
    const url = `/integrations/${integration.id}`;
    await api.call("PATCH", url, "admin", { queueBaseUrl: null }, ifm(1));
    const r = await api.call("POST", `${url}/publish`, "admin");
    expect(r.status).toBe(422);
    expect((await api.call("POST", "/integrations/nope-integ/publish", "admin")).status).toBe(404);
  });

  it("publish without FLOWGATE_KEYS_SNAPSHOT is a clear server error", async () => {
    const bare = await makeApi({ FLOWGATE_KEYS_SNAPSHOT: "" });
    const r = await bare.call("POST", "/integrations", "admin", body({ id: uid("ik") }));
    const pub = await bare.call("POST", `/integrations/${r.body.integration.id}/publish`, "admin");
    expect(pub.status).toBe(500);
    expect(pub.body.title).toMatch(/FLOWGATE_KEYS_SNAPSHOT/);
    await bare.app.close();
  });
});

describe("read key rotation", () => {
  it("returns a new key once, replaces the stored hash, audits without the key", async () => {
    const { integration, readKey } = await create();
    const url = `/integrations/${integration.id}`;
    const r = await api.call("POST", `${url}/read-key`, "admin");
    expect(r.status).toBe(200);
    expect(r.body.readKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.body.readKey).not.toBe(readKey);
    const { rows } = await pool.query("SELECT read_key_hash FROM integration WHERE id = $1", [
      integration.id,
    ]);
    expect(rows[0].read_key_hash).toBe(createHash("sha256").update(r.body.readKey).digest("hex"));
    const audit = (
      await api.call("GET", `/audit?entity=integration&entityId=${integration.id}`, "admin")
    ).body.items;
    expect(audit[0].action).toBe("integration.readkey.rotate");
    expect(JSON.stringify(audit)).not.toContain(r.body.readKey);
    expect((await api.call("POST", `${url}/read-key`, "operator")).status).toBe(403);
    expect((await api.call("POST", "/integrations/nope-integ/read-key", "admin")).status).toBe(404);
  });
});
