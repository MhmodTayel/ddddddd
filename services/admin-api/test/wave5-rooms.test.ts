import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, makeApi, roomBody, uid } from "./helpers.ts";

let api: Api;
beforeAll(async () => {
  api = await makeApi();
});
afterAll(async () => {
  await api.app.close();
});

const net = {
  activatePerMin: 600,
  deactivatePerMin: 200,
  deactivateAfterMin: 5,
  timeoutPolicy: "open",
  timeoutSessionMin: 3,
  tryPassTimeoutMs: 500,
};
const create = (over: Record<string, unknown>) =>
  api.call("POST", "/rooms", "roomEditor", roomBody(uid("w5"), over));
const codes = (r: { body: { issues?: { path: string; code: string }[] } }) =>
  (r.body.issues ?? []).map((i) => `${i.path}:${i.code}`);

describe("RoomDraft.safetyNet / attestedPowDiff", () => {
  it("defaults to null and round-trips through create, get and patch", async () => {
    const plain = await create({});
    expect(plain.status).toBe(201);
    expect(plain.body.draft.safetyNet).toBeNull();
    expect(plain.body.draft.attestedPowDiff).toBeNull();

    const sn = await create({ mode: "safety_net", safetyNet: net, attestedPowDiff: 4 });
    expect(sn.status).toBe(201);
    expect(sn.body.draft.safetyNet).toEqual(net);
    expect(sn.body.draft.attestedPowDiff).toBe(4);
    const id = sn.body.draft.id;
    const got = await api.call("GET", `/rooms/${id}`, "viewer");
    expect(got.body.draft.safetyNet).toEqual(net);

    const patched = await api.call(
      "PATCH",
      `/rooms/${id}`,
      "roomEditor",
      { safetyNet: { ...net, activatePerMin: 900 } },
      { "if-match": '"0"' },
    );
    expect(patched.status).toBe(200);
    expect(patched.body.draft.safetyNet.activatePerMin).toBe(900);
  });

  it("mode safety_net requires safetyNet (422)", async () => {
    const r = await create({ mode: "safety_net" });
    expect(r.status).toBe(422);
    expect(codes(r)).toContain("safetyNet:required");
  });

  it("validates hysteresis and ranges", async () => {
    const bad = async (over: Record<string, unknown>) =>
      create({ mode: "safety_net", safetyNet: { ...net, ...over } });
    for (const over of [
      { deactivatePerMin: 600 },
      { deactivatePerMin: 700 },
      { tryPassTimeoutMs: 299 },
      { tryPassTimeoutMs: 801 },
      { timeoutSessionMin: 0 },
      { timeoutSessionMin: 31 },
      { timeoutPolicy: "maybe" },
      { deactivateAfterMin: 0 },
      { extra: 1 },
    ]) {
      const r = await bad(over);
      expect(r.status, JSON.stringify(over)).toBe(422);
      expect(codes(r)).toContain("safetyNet:invalid");
    }
    expect((await bad({ tryPassTimeoutMs: 300 })).status).toBe(201);
    expect((await bad({ tryPassTimeoutMs: 800, timeoutSessionMin: 30 })).status).toBe(201);
  });

  it("attestedPowDiff must be within 0..pow.diff", async () => {
    const over = await create({ pow: { enabled: true, diff: 6 }, attestedPowDiff: 7 });
    expect(over.status).toBe(422);
    expect(codes(over)).toContain("attestedPowDiff:range");
    expect((await create({ attestedPowDiff: 25 })).status).toBe(422);
    expect((await create({ attestedPowDiff: -1 })).status).toBe(422);
    expect((await create({ pow: { enabled: true, diff: 6 }, attestedPowDiff: 6 })).status).toBe(
      201,
    );
    expect((await create({ attestedPowDiff: 0 })).status).toBe(201);
  });
});
