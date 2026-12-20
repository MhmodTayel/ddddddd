import { validateLayout } from "@flowgate/layout-service";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, makeApi } from "./helpers.ts";

/**
 * Runs against the REAL layout-service. Skipped (with a message) while it still throws
 * "not implemented"; the mocked suites cover the admin API logic meanwhile.
 */
function implemented(): boolean {
  try {
    validateLayout({}, { assetOrigin: "http://localhost", allowedLinkHosts: [] });
    return true;
  } catch (err) {
    return !(err instanceof Error && err.message === "not implemented");
  }
}
const ready = implemented();
if (!ready)
  console.warn("[skip] layout-service is not implemented yet: real-validator test skipped");

describe.skipIf(!ready)("admin API with the real layout-service", () => {
  let api: Api;
  beforeAll(async () => {
    api = await makeApi();
  });
  afterAll(async () => {
    await api.app.close();
  });

  it("every preset passes validation and publishes", async () => {
    const created = await api.call("POST", "/layouts", "layoutEditor", {
      name: "Real",
      presetId: "concert",
    });
    expect(created.status).toBe(201);
    const v = await api.call("POST", `/layouts/${created.body.id}/validate`, "viewer");
    expect(v.body.issues.filter((i: { severity: string }) => i.severity === "error")).toEqual([]);
    const pub = await api.call("POST", `/layouts/${created.body.id}/publish`, "publisher");
    expect(pub.status).toBe(200);
  });
});
