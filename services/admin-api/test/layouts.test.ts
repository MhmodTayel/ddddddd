import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { makePool } from "@flowgate/db";
import { PRESET_ASSET_BASE } from "@flowgate/layout-presets";
import { validateLayout } from "@flowgate/layout-service";
import type { LayoutDoc } from "@flowgate/protocol";
import { roomKeys } from "@flowgate/redis-scripts";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectStore } from "../src/storage.ts";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";
import { mockValidate } from "./mocks.ts";

vi.mock("@flowgate/layout-service", async (orig) => {
  const actual = await orig<typeof import("@flowgate/layout-service")>();
  return { ...actual, validateLayout: vi.fn() };
});

let api: Api;
let redis: Redis;
let pool: Pool;
let store: ObjectStore;

beforeAll(async () => {
  api = await makeApi();
  redis = new Redis(api.cfg.redisUrl);
  pool = makePool(api.cfg.databaseUrl, 3);
  store = api.app.get(ObjectStore, { strict: false });
});
beforeEach(() => {
  vi.mocked(validateLayout).mockReset().mockImplementation(mockValidate);
});
afterAll(async () => {
  await api.app.close();
  redis.disconnect();
  await pool.end();
});

const head = (key: string) =>
  store.client.send(new HeadObjectCommand({ Bucket: store.bucket, Key: key }));

const mkLayout = async (
  body: Record<string, unknown>,
  who: "layoutEditor" | "admin" = "layoutEditor",
) => {
  const r = await api.call("POST", "/layouts", who, { name: "Test layout", ...body });
  expect(r.status).toBe(201);
  return r.body as {
    id: string;
    draft: LayoutDoc;
    mode: string;
    presetId: string | null;
    needsApproval: boolean;
    approvedBy: string | null;
  };
};

describe("presets and creation", () => {
  it("lists the presets with thumbnails on the assets origin", async () => {
    const r = await api.call("GET", "/layout-presets", "viewer");
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(8);
    const classic = r.body.find((p: { id: string }) => p.id === "classic");
    expect(classic.thumbnailUrl).toBe(`${api.cfg.assetsBaseUrl}/presets/thumbnails/classic.webp`);
    expect(classic.name.ar).toBeTruthy();
    expect(await store.exists("presets/thumbnails/classic.webp")).toBe(true);
    const res = await fetch(classic.thumbnailUrl);
    expect(res.status).toBe(200);
  });

  it("creates from a preset: assets copied to S3, asset rows, URLs rewritten", async () => {
    const l = await mkLayout({ presetId: "stadium-night" });
    expect(l).toMatchObject({ mode: "theme", presetId: "stadium-night", needsApproval: false });
    const json = JSON.stringify(l.draft);
    expect(json).not.toContain(PRESET_ASSET_BASE);
    const bg = l.draft.branding.background?.image;
    const logo = l.draft.branding.logo;
    expect(bg?.url).toBe(`${api.cfg.assetsBaseUrl}/assets/${bg?.sha256}.webp`);
    expect(logo?.url).toMatch(new RegExp(`^${api.cfg.assetsBaseUrl}/assets/[0-9a-f]{64}\\.webp$`));
    for (const a of [bg, logo]) {
      expect(await store.exists(`assets/${a?.sha256}.webp`)).toBe(true);
      const row = await pool.query("SELECT * FROM asset WHERE id = $1 AND tenant_id = $2", [
        a?.id,
        api.cfg.tenantId,
      ]);
      expect(row.rows[0]).toMatchObject({ sha256: a?.sha256, mime: "image/webp" });
    }
    const obj = await head(`assets/${bg?.sha256}.webp`);
    expect(obj.CacheControl).toContain("immutable");
    expect((await fetch(bg?.url as string)).status).toBe(200);
    expect(l.draft.layoutId).toBe(l.id);
    // a second layout from the same preset dedupes assets
    const l2 = await mkLayout({ presetId: "stadium-night" });
    expect(l2.draft.branding.logo?.id).toBe(logo?.id);
  });

  it("creates the default layout for each mode, and rejects bad requests", async () => {
    const blocks = await mkLayout({ mode: "blocks" });
    expect(blocks.draft.page?.main.some((b) => b.type === "queue-status")).toBe(true);
    const html = await mkLayout({ mode: "html" });
    expect(html.needsApproval).toBe(true);
    expect(html.draft.template?.slots).toContain("queue-status");
    const theme = await mkLayout({});
    expect(theme.mode).toBe("theme");
    expect((await api.call("POST", "/layouts", "layoutEditor", { name: "" })).status).toBe(422);
    expect(
      (await api.call("POST", "/layouts", "layoutEditor", { name: "x", presetId: "nope" })).status,
    ).toBe(422);
    expect((await api.call("POST", "/layouts", "viewer", { name: "x" })).status).toBe(403);
  });

  it("gets and lists layouts", async () => {
    const l = await mkLayout({});
    expect((await api.call("GET", `/layouts/${l.id}`, "viewer")).body.id).toBe(l.id);
    expect((await api.call("GET", "/layouts/lay-missing", "viewer")).status).toBe(404);
    const list = await api.call("GET", "/layouts", "viewer");
    expect(list.body.items.some((x: { id: string }) => x.id === l.id)).toBe(true);
  });
});

describe("draft, validate, approve", () => {
  it("PUT draft bumps revision, clears approval, and validates shape", async () => {
    const l = await mkLayout({ mode: "html" });
    const approved = await api.call("POST", `/layouts/${l.id}/approve`, "publisher");
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ approvedBy: "pablo", needsApproval: false });
    const doc = { ...l.draft, name: "Renamed" };
    const put = await api.call("PUT", `/layouts/${l.id}/draft`, "layoutEditor", doc);
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ name: "Renamed", approvedBy: null, needsApproval: true });
    expect(put.body.draftUpdatedBy).toBe("lena");
    const rev = await pool.query("SELECT revision FROM layout WHERE id = $1", [l.id]);
    expect(rev.rows[0].revision).toBe(1);
    const bad = await api.call("PUT", `/layouts/${l.id}/draft`, "layoutEditor", { mode: "blocks" });
    expect(bad.status).toBe(422);
    expect(bad.body.issues.map((i: { path: string }) => i.path)).toEqual(
      expect.arrayContaining(["schema", "page"]),
    );
    expect((await api.call("PUT", `/layouts/${l.id}/draft`, "viewer", doc)).status).toBe(403);
  });

  it("validate passes the policy (assets origin, link hosts) to validateLayout", async () => {
    const l = await mkLayout({});
    const r = await api.call("POST", `/layouts/${l.id}/validate`, "viewer");
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.issues[0].severity).toBe("warning");
    const [, policy] = vi.mocked(validateLayout).mock.calls[0] ?? [];
    expect(policy).toEqual({
      assetOrigin: api.cfg.assetsBaseUrl,
      allowedLinkHosts: ["tazkarti.com"],
    });
    // an explicit document in the body is validated instead of the draft
    await api.call("POST", `/layouts/${l.id}/validate`, "viewer", {
      name: "INVALID",
      mode: "theme",
    });
    expect(vi.mocked(validateLayout).mock.calls[1]?.[0]).toMatchObject({ name: "INVALID" });
  });

  it("approve: html only, never the author, needs layouts.approve", async () => {
    const theme = await mkLayout({});
    expect((await api.call("POST", `/layouts/${theme.id}/approve`, "publisher")).status).toBe(409);
    const html = await mkLayout({ mode: "html" }, "admin"); // authored by adam
    const self = await api.call("POST", `/layouts/${html.id}/approve`, "admin");
    expect(self.status).toBe(403);
    expect((await api.call("POST", `/layouts/${html.id}/approve`, "layoutEditor")).status).toBe(
      403,
    );
    const ok = await api.call("POST", `/layouts/${html.id}/approve`, "publisher");
    expect(ok.body.approvedBy).toBe("pablo");
    const audit = await api.call("GET", `/audit?entity=layout&entityId=${html.id}`, "admin");
    expect(audit.body.items.map((e: { action: string }) => e.action)).toEqual([
      "layout.approve",
      "layout.create",
    ]);
  });
});

describe("publish and rollback", () => {
  it("publishes: version row, immutable S3 object, published_version, audit", async () => {
    const l = await mkLayout({ presetId: "classic" });
    const r = await api.call("POST", `/layouts/${l.id}/publish`, "publisher");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      version: 1,
      layoutRef: `${l.id}@1`,
      url: `${api.cfg.assetsBaseUrl}/layouts/${l.id}/1.json`,
    });
    const obj = await head(`layouts/${l.id}/1.json`);
    expect(obj.CacheControl).toBe("public, max-age=31536000, immutable");
    expect(obj.ContentType).toBe("application/json");
    const served = (await (await fetch(r.body.url)).json()) as LayoutDoc;
    expect(served).toMatchObject({ layoutId: l.id, version: 1, mode: "theme" });
    const v = await pool.query("SELECT * FROM layout_version WHERE layout_id = $1", [l.id]);
    expect(v.rows[0]).toMatchObject({ version: 1, published_by: "pablo" });
    expect(v.rows[0].hash).toMatch(/^[0-9a-f]{64}$/);
    expect(v.rows[0].doc.version).toBe(1);
    expect((await api.call("GET", `/layouts/${l.id}`, "viewer")).body.publishedVersion).toBe(1);
    const vs = await api.call("GET", `/layouts/${l.id}/versions`, "viewer");
    expect(vs.body).toHaveLength(1);
    expect((await api.call("POST", `/layouts/${l.id}/publish`, "layoutEditor")).status).toBe(403);
  });

  it("validation errors → 422 with issues; nothing is published", async () => {
    const l = await mkLayout({});
    const draft = { ...l.draft, name: "INVALID" };
    await api.call("PUT", `/layouts/${l.id}/draft`, "layoutEditor", draft);
    const r = await api.call("POST", `/layouts/${l.id}/publish`, "publisher");
    expect(r.status).toBe(422);
    expect(r.body.issues[0]).toMatchObject({ path: "name", severity: "error" });
    expect(await store.exists(`layouts/${l.id}/1.json`)).toBe(false);
    expect((await api.call("GET", `/layouts/${l.id}`, "viewer")).body.publishedVersion).toBeNull();
  });

  it("html layouts need approval first", async () => {
    const l = await mkLayout({ mode: "html" });
    const no = await api.call("POST", `/layouts/${l.id}/publish`, "publisher");
    expect(no.status).toBe(409);
    await api.call("POST", `/layouts/${l.id}/approve`, "publisher");
    const ok = await api.call("POST", `/layouts/${l.id}/publish`, "publisher");
    expect(ok.status).toBe(200);
    const vs = await api.call("GET", `/layouts/${l.id}/versions`, "viewer");
    expect(vs.body[0].approvedBy).toBe("pablo");
  });

  it("republishes every published room using the layout with the new layoutRef", async () => {
    const l = await mkLayout({ presetId: "classic" });
    const rid = uid("room");
    const draftOnly = uid("room");
    for (const id of [rid, draftOnly])
      expect(
        (await api.call("POST", "/rooms", "roomEditor", roomBody(id, { layoutId: l.id }))).status,
      ).toBe(201);
    await api.call("POST", `/rooms/${rid}/publish`, "roomEditor");
    expect(JSON.parse((await redis.get(roomKeys(rid).config)) as string).layoutRef).toBeNull();

    const first = await api.call("POST", `/layouts/${l.id}/publish`, "publisher");
    expect(JSON.parse(first.headers["x-flowgate-republish"] as string)).toEqual({
      republishedRoomIds: [rid],
      failedRoomIds: [],
    });
    expect(first.body).toMatchObject({ version: 1, layoutRef: `${l.id}@1` });
    let cfg = JSON.parse((await redis.get(roomKeys(rid).config)) as string);
    expect(cfg).toMatchObject({ version: 2, layoutRef: `${l.id}@1` });
    let room = (await api.call("GET", `/rooms/${rid}`, "viewer")).body;
    expect(room).toMatchObject({ publishedVersion: 2, dirty: false });
    // the draft-only room is not published by a layout publish
    expect(
      (await api.call("GET", `/rooms/${draftOnly}`, "viewer")).body.publishedVersion,
    ).toBeNull();

    await api.call("POST", `/layouts/${l.id}/publish`, "publisher");
    cfg = JSON.parse((await redis.get(roomKeys(rid).config)) as string);
    expect(cfg).toMatchObject({ version: 3, layoutRef: `${l.id}@2` });
    room = (await api.call("GET", `/rooms/${rid}`, "viewer")).body;
    expect(room.dirty).toBe(false);
    const audit = await api.call("GET", `/audit?entity=room&entityId=${rid}`, "admin");
    expect(audit.body.items[0].action).toBe("room.layout_republish");
  });

  it("rollback republishes an older doc as a new version and moves the rooms", async () => {
    const l = await mkLayout({ presetId: "minimal" });
    const rid = uid("room");
    await api.call("POST", "/rooms", "roomEditor", roomBody(rid, { layoutId: l.id }));
    await api.call("POST", `/layouts/${l.id}/publish`, "publisher"); // v1
    await api.call("POST", `/rooms/${rid}/publish`, "roomEditor"); // room v1 @ layout v1
    await api.call("PUT", `/layouts/${l.id}/draft`, "layoutEditor", { ...l.draft, name: "Second" });
    await api.call("POST", `/layouts/${l.id}/publish`, "publisher"); // v2
    const rb = await api.call("POST", `/layouts/${l.id}/rollback/1`, "publisher");
    expect(rb.status).toBe(200);
    expect(rb.body).toMatchObject({ version: 3, layoutRef: `${l.id}@3` });
    const doc = (await (await fetch(rb.body.url)).json()) as LayoutDoc;
    expect(doc).toMatchObject({ version: 3, name: "Test layout" });
    expect((await api.call("GET", `/layouts/${l.id}`, "viewer")).body.publishedVersion).toBe(3);
    const cfg = JSON.parse((await redis.get(roomKeys(rid).config)) as string);
    expect(cfg.layoutRef).toBe(`${l.id}@3`);
    expect((await api.call("POST", `/layouts/${l.id}/rollback/9`, "publisher")).status).toBe(404);
    expect((await api.call("POST", `/layouts/${l.id}/rollback/x`, "publisher")).status).toBe(422);
    const audit = await api.call("GET", `/audit?entity=layout&entityId=${l.id}`, "admin");
    expect(audit.body.items[0]).toMatchObject({ action: "layout.rollback" });
    expect(audit.body.items[0].after.rolledBackTo).toBe(1);
  });
});
