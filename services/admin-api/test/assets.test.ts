import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { makePool } from "@flowgate/db";
import { processImage } from "@flowgate/layout-service";
import { LAYOUT_LIMITS } from "@flowgate/protocol";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectStore } from "../src/storage.ts";
import { type Api, makeApi, multipart } from "./helpers.ts";
import { mockProcess } from "./mocks.ts";

vi.mock("@flowgate/layout-service", async (orig) => {
  const actual = await orig<typeof import("@flowgate/layout-service")>();
  return { ...actual, processImage: vi.fn() };
});

let api: Api;
let pool: Pool;
let store: ObjectStore;

beforeAll(async () => {
  api = await makeApi();
  pool = makePool(api.cfg.databaseUrl, 2);
  store = api.app.get(ObjectStore, { strict: false });
});
beforeEach(() => {
  vi.mocked(processImage).mockReset().mockImplementation(mockProcess);
});
afterAll(async () => {
  await api.app.close();
  await pool.end();
});

const upload = async (
  who: string | null,
  data: Buffer,
  kind: string | null = "logo",
  filename = "logo.png",
) => {
  const parts = [
    ...(kind ? [{ name: "kind", value: kind }] : []),
    { name: "file", filename, data, type: "image/png" },
  ];
  const { payload, headers } = multipart(parts);
  const res = await api.app.inject({
    method: "POST",
    url: "/admin/v1/assets",
    payload,
    headers: { ...headers, ...(who ? { authorization: `Bearer tok-${who}` } : {}) },
  });
  return { status: res.statusCode, body: JSON.parse(res.body || "null"), headers: res.headers };
};

const png = (n: number) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    Buffer.from(`unique-${n}-${Math.random()}`),
  ]);

describe("POST /assets", () => {
  it("stores a content-addressed immutable object and returns an AssetRef", async () => {
    const bytes = png(1);
    const r = await upload("layoutEditor", bytes);
    expect(r.status).toBe(201);
    const a = r.body.asset;
    expect(a).toMatchObject({ mime: "image/png", width: 4, height: 4 });
    expect(a.url).toBe(`${api.cfg.assetsBaseUrl}/assets/${a.sha256}.png`);
    const head = await store.client.send(
      new HeadObjectCommand({ Bucket: store.bucket, Key: `assets/${a.sha256}.png` }),
    );
    expect(head.CacheControl).toBe("public, max-age=31536000, immutable");
    expect(head.ContentType).toBe("image/png");
    expect(Buffer.from(await (await fetch(a.url)).arrayBuffer()).equals(bytes)).toBe(true);
    const row = await pool.query("SELECT * FROM asset WHERE id = $1", [a.id]);
    expect(row.rows[0]).toMatchObject({
      tenant_id: api.cfg.tenantId,
      uploaded_by: "lena",
      original_name: "logo.png",
    });
    expect(vi.mocked(processImage).mock.calls[0]?.[1]).toBe("logo");
  });

  it("dedupes on (tenant, sha256) and audits each upload", async () => {
    const bytes = png(2);
    const a = (await upload("layoutEditor", bytes, "image")).body.asset;
    const b = (await upload("admin", bytes, "background")).body.asset;
    expect(b.id).toBe(a.id);
    const n = await pool.query(
      "SELECT count(*)::int AS n FROM asset WHERE tenant_id = $1 AND sha256 = $2",
      [api.cfg.tenantId, a.sha256],
    );
    expect(n.rows[0].n).toBe(1);
    const audit = await pool.query(
      "SELECT actor FROM audit_log WHERE entity = 'asset' AND entity_id = $1 ORDER BY id",
      [a.id],
    );
    expect(audit.rows.map((x) => x.actor)).toEqual(["lena", "adam"]);
  });

  it("auth: 401 without token, 403 for viewers", async () => {
    expect((await upload(null, png(3))).status).toBe(401);
    expect((await upload("viewer", png(3))).status).toBe(403);
  });

  it("maps AssetRejectedError to 415 / 413 / 422", async () => {
    const gif = await upload("layoutEditor", Buffer.from("GIF89a-data"));
    expect(gif.status).toBe(415);
    expect(gif.body.code).toBe("UNSUPPORTED_MEDIA");
    const big = await upload("layoutEditor", Buffer.from("BIGGER"));
    expect(big.status).toBe(413);
    expect(big.body.code).toBe("PAYLOAD_TOO_LARGE");
    const bad = await upload("layoutEditor", Buffer.from("BAD-DATA"));
    expect(bad.status).toBe(422);
    expect(bad.headers["content-type"]).toContain("application/problem+json");
  });

  it("413 when the upload exceeds the multipart limit; 422 for a missing kind or file", async () => {
    const huge = await upload(
      "layoutEditor",
      Buffer.alloc(LAYOUT_LIMITS.backgroundBytes + 1024, 1),
    );
    expect(huge.status).toBe(413);
    expect(huge.body.code).toBe("PAYLOAD_TOO_LARGE");
    expect((await upload("layoutEditor", png(4), null)).status).toBe(422);
    expect((await upload("layoutEditor", png(4), "banner")).status).toBe(422);
    const { payload, headers } = multipart([{ name: "kind", value: "logo" }]);
    const res = await api.app.inject({
      method: "POST",
      url: "/admin/v1/assets",
      payload,
      headers: { ...headers, authorization: "Bearer tok-layoutEditor" },
    });
    expect(res.statusCode).toBe(422);
  });
});
