import { makePool } from "@flowgate/db";
import type { DynamicOutflowConfig } from "@flowgate/protocol";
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

const dyn: DynamicOutflowConfig = {
  backend: "checkout-a",
  minPerMin: 120,
  maxPerMin: 1200,
  increasePct: 10,
  decreaseFactor: 0.7,
  stepSec: 30,
  sloP95Ms: 800,
  sloErrorRate: 0.02,
  staleAfterSec: 60,
};
const codes = (r: { body: { issues?: { path: string; code: string }[] } }) =>
  (r.body.issues ?? []).map((i) => `${i.path}:${i.code}`);

describe("itemTtlSec ≥ queueNumberValiditySec + 900 (review #125)", () => {
  it("rejects a draft whose items would not outlive the archive grace", async () => {
    const r = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("w7"), { queueNumberValiditySec: 600, itemTtlSec: 1499 }),
    );
    expect(r.status).toBe(422);
    expect(codes(r)).toContain("itemTtlSec:itemTtlSec.archive");
    const ok = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("w7"), { queueNumberValiditySec: 600, itemTtlSec: 1500 }),
    );
    expect(ok.status).toBe(201);
  });

  it("PATCH raising the validity past the ttl is rejected", async () => {
    const id = uid("w7");
    await api.call("POST", "/rooms", "roomEditor", roomBody(id));
    const r = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { queueNumberValiditySec: 86400 },
      { "if-match": '"0"' },
    );
    expect(r.status).toBe(422);
    expect(codes(r)).toContain("itemTtlSec:itemTtlSec.archive");
  });
});

describe("PUT /rooms/:id/outflow with dynamicOutflow (review #119)", () => {
  it("perMin must stay within [minPerMin, maxPerMin]", async () => {
    const id = uid("w7");
    expect(
      (await api.call("POST", "/rooms", "roomEditor", roomBody(id, { dynamicOutflow: dyn })))
        .status,
    ).toBe(201);
    for (const perMin of [119, 1201]) {
      const r = await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin });
      expect(r.status, String(perMin)).toBe(422);
      expect(codes(r)).toContain("perMin:perMin.range");
    }
    expect(
      (await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 120 })).status,
    ).toBe(200);
  });

  it("a room without dynamicOutflow keeps the plain limits", async () => {
    const id = uid("w7");
    await api.call("POST", "/rooms", "roomEditor", roomBody(id));
    expect((await api.call("PUT", `/rooms/${id}/outflow`, "operator", { perMin: 6 })).status).toBe(
      200,
    );
  });
});

describe("GET /rooms?missingCaptchaKey=true (review #109)", () => {
  it("lists published rooms whose captcha site key is null", async () => {
    const noKey = uid("w7");
    const withKey = uid("w7");
    const draftNoKey = uid("w7");
    await api.call("POST", "/rooms", "roomEditor", roomBody(noKey));
    await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(withKey, { captcha: { mode: "always", siteKey: "site-key-1" } }),
    );
    await api.call("POST", "/rooms", "roomEditor", roomBody(draftNoKey));
    for (const id of [noKey, withKey])
      expect((await api.call("POST", `/rooms/${id}/publish`, "roomEditor")).status).toBe(200);

    const ids = async (q: string) => {
      const out: string[] = [];
      let cursor = "";
      do {
        const r = await api.call(
          "GET",
          `/rooms?${q}${cursor ? `&cursor=${cursor}` : ""}`,
          "viewer",
        );
        expect(r.status).toBe(200);
        out.push(...r.body.items.map((x: { id: string }) => x.id));
        cursor = r.body.nextCursor ?? "";
      } while (cursor);
      return out;
    };
    const missing = await ids("missingCaptchaKey=true");
    expect(missing).toContain(noKey);
    expect(missing).not.toContain(withKey);
    expect(missing).not.toContain(draftNoKey);
    expect(await ids("missingCaptchaKey=false")).toContain(withKey);
    expect((await api.call("GET", "/rooms?missingCaptchaKey=maybe", "viewer")).status).toBe(422);
  });
});

describe("captcha mode risk (H4)", () => {
  it("new drafts default to off; risk is rejected with captcha.riskUnavailable", async () => {
    const id = uid("w7");
    const ok = await api.call("POST", "/rooms", "roomEditor", roomBody(id));
    expect(ok.status).toBe(201);
    expect((await api.call("GET", `/rooms/${id}`, "viewer")).body.draft.captcha.mode).toBe("off");
    const bad = await api.call(
      "POST",
      "/rooms",
      "roomEditor",
      roomBody(uid("w7"), { captcha: { mode: "risk", siteKey: null } }),
    );
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain("captcha.riskUnavailable");
    const patch = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { captcha: { mode: "risk", siteKey: "k" } },
      { "if-match": '"0"' },
    );
    expect(patch.status).toBe(422);
  });
});
