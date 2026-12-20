import { describe, expect, it } from "vitest";
import { defaultRoomDraft } from "../forms/roomForm.ts";
import { HttpAdminClient, qs } from "./http.ts";
import { MockAdminClient } from "./mock.ts";
import { AdminApiError, codeFromStatus, parseProblem } from "./problem.ts";

describe("problem parsing", () => {
  it("parses application/problem+json with issues", () => {
    const e = parseProblem(422, "application/problem+json; charset=utf-8", {
      type: "about:blank",
      title: "Bad room",
      status: 422,
      code: "VALIDATION_FAILED",
      issues: [
        { path: "tickMs", code: "range", message: "too low", severity: "error" },
        { nope: 1 },
      ],
    });
    expect(e).toBeInstanceOf(AdminApiError);
    expect(e.code).toBe("VALIDATION_FAILED");
    expect(e.message).toBe("Bad room");
    expect(e.issues).toHaveLength(1);
  });
  it("falls back to the HTTP status for non-problem bodies", () => {
    const e = parseProblem(409, "text/html", "<html>");
    expect(e.code).toBe("CONFLICT");
    expect(e.isConflict).toBe(true);
    expect(codeFromStatus(503)).toBe("INTERNAL");
  });
  it("ignores unknown codes", () => {
    expect(parseProblem(404, "application/problem+json", { code: "WAT", title: "x" }).code).toBe(
      "NOT_FOUND",
    );
  });
});

interface Call {
  url: string;
  init: RequestInit;
}
function fakeFetch(res: { status: number; body?: unknown; ct?: string }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(res.body === undefined ? "" : JSON.stringify(res.body), {
      status: res.status,
      headers: { "content-type": res.ct ?? "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, f };
}

describe("HttpAdminClient", () => {
  it("sends bearer token, base path and If-Match on PATCH", async () => {
    const { calls, f } = fakeFetch({ status: 200, body: { revision: 5 } });
    const c = new HttpAdminClient({ baseUrl: "http://api", getToken: () => "dev-token", fetch: f });
    await c.patchRoom("r 1", { outflowPerMin: 10 }, 4);
    const call = calls[0];
    expect(call?.url).toBe("http://api/admin/v1/rooms/r%201");
    expect(call?.init.method).toBe("PATCH");
    const h = call?.init.headers as Record<string, string>;
    expect(h.authorization).toBe("Bearer dev-token");
    expect(h["if-match"]).toBe('"4"');
    expect(call?.init.body).toBe('{"outflowPerMin":10}');
  });
  it("throws AdminApiError on 409 problem+json", async () => {
    const { f } = fakeFetch({
      status: 409,
      ct: "application/problem+json",
      body: { type: "x", title: "Stale revision", status: 409, code: "CONFLICT" },
    });
    const c = new HttpAdminClient({ baseUrl: "", getToken: () => null, fetch: f });
    await expect(c.patchRoom("a", {}, 1)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Stale revision",
    });
  });
  it("maps network failures to an AdminApiError", async () => {
    const c = new HttpAdminClient({
      baseUrl: "",
      getToken: () => null,
      fetch: (async () => {
        throw new TypeError("down");
      }) as unknown as typeof fetch,
    });
    await expect(c.me()).rejects.toMatchObject({ status: 0 });
  });
  it("builds queries with defined values only", () => {
    expect(qs({ a: "1", b: undefined, c: "" })).toBe("?a=1");
    expect(qs({})).toBe("");
  });
  it("posts multipart for assets without a JSON content-type", async () => {
    const { calls, f } = fakeFetch({ status: 200, body: { asset: {} } });
    const c = new HttpAdminClient({ baseUrl: "", getToken: () => null, fetch: f });
    await c.uploadAsset(new File(["x"], "a.png", { type: "image/png" }), "logo");
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h["content-type"]).toBeUndefined();
    expect(calls[0]?.init.body).toBeInstanceOf(FormData);
  });
});

const mock = (role = "admin") => new MockAdminClient({ latencyMs: 0, role });

describe("MockAdminClient", () => {
  it("seeds 3 rooms in different phases", async () => {
    const { items } = await mock().listRooms();
    expect(items.map((r) => r.phase).sort()).toEqual([null, "pre", "queue"].sort());
    expect((await mock().listRooms({ q: "ahly" })).items).toHaveLength(1);
    expect((await mock().listRooms({ status: "draft" })).items).toHaveLength(1);
  });
  it("enforces If-Match revisions (409) and bumps revision", async () => {
    const c = mock();
    const r = await c.getRoom("egypt-morocco");
    const ok = await c.patchRoom("egypt-morocco", { tickMs: 500 }, r.revision);
    expect(ok.revision).toBe(r.revision + 1);
    expect(ok.dirty).toBe(true);
    await expect(c.patchRoom("egypt-morocco", { tickMs: 600 }, r.revision)).rejects.toMatchObject({
      status: 409,
      code: "CONFLICT",
    });
  });
  it("rejects invalid patches with issues (422)", async () => {
    const c = mock();
    const r = await c.getRoom("egypt-morocco");
    const e = (await c
      .patchRoom("egypt-morocco", { tickMs: 10 }, r.revision)
      .catch((x) => x)) as AdminApiError;
    expect(e).toBeInstanceOf(AdminApiError);
    expect(e.issues[0]?.path).toBe("tickMs");
  });
  it("publishes a new version and clears dirty", async () => {
    const c = mock();
    const r = await c.getRoom("egypt-morocco");
    await c.patchRoom("egypt-morocco", { enabled: false }, r.revision);
    const p = await c.publishRoom("egypt-morocco");
    expect(p.version).toBe(15);
    expect((await c.getRoom("egypt-morocco")).dirty).toBe(false);
  });
  it("creates rooms and rejects duplicate ids", async () => {
    const c = mock();
    const d = { ...defaultRoomDraft("new-room"), displayName: { en: "N", ar: "ن" } };
    d.schedule.startAt = new Date(Date.now() + 3600_000).toISOString();
    expect((await c.createRoom(d)).draft.id).toBe("new-room");
    await expect(c.createRoom(d)).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("moves live numbers over time and reacts to commands", async () => {
    let t = 1_800_000_000_000;
    const c = new MockAdminClient({ latencyMs: 0, now: () => t });
    const a = await c.getLive("egypt-morocco");
    t += 60_000;
    const b = await c.getLive("egypt-morocco");
    expect(b.waiting).toBeLessThan(a.waiting);
    expect(a.phase).toBe("queue");
    await c.sendCommand("egypt-morocco", { cmd: "pause" });
    expect((await c.getLive("egypt-morocco")).phase).toBe("paused");
    expect((await c.getStats("egypt-morocco")).length).toBe(30);
  });
  it("applies outflow and broadcast through new versions and audits them", async () => {
    const c = mock();
    const v = await c.setOutflow("egypt-morocco", { perMin: 6000 });
    expect(v.version).toBe(15);
    expect((await c.getRoom("egypt-morocco")).draft.outflowPerMin).toBe(6000);
    await c.setBroadcast("egypt-morocco", { message: { en: "Hi", ar: "مرحبا" } });
    const a = await c.listAudit({ entity: "room" });
    expect(a.items[0]?.action).toBe("room.broadcast");
  });
  it("respects permissions", async () => {
    const v = mock("viewer");
    await expect(v.sendCommand("egypt-morocco", { cmd: "pause" })).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      mock("operator").sendCommand("egypt-morocco", { cmd: "post" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(v.listAudit()).rejects.toMatchObject({ status: 403 });
  });
  it("has 2 layouts and the presets, and creates from a preset", async () => {
    const c = mock();
    expect((await c.listLayouts()).items).toHaveLength(2);
    expect((await c.listPresets()).length).toBeGreaterThanOrEqual(8);
    const l = await c.createLayout({ name: "From html", presetId: "html-starter" });
    expect(l.draft.mode).toBe("html");
    expect(l.needsApproval).toBe(true);
  });
  it("validates html (removed list), requires approval, publishes and rolls back", async () => {
    const c = mock();
    const l = await c.createLayout({ name: "Dirty html", presetId: "html-starter" });
    const doc = structuredClone(l.draft);
    if (!doc.template) throw new Error("template expected");
    doc.template.html.en = `${doc.template.html.en ?? ""}<script>alert(1)</script><p onclick="x()" style="color:red">hi</p>`;
    const v = await c.validateLayout(l.id, doc);
    expect(v.removed.join(" ")).toContain("<script> in en");
    expect(v.removed.join(" ")).toContain("inline event handlers");
    expect(v.doc?.template?.html.en).not.toContain("<script>");
    await c.putLayoutDraft(l.id, doc);
    await expect(c.publishLayout(l.id)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(c.approveLayout(l.id)).rejects.toMatchObject({ status: 403 }); // author ≠ approver
    const theme = await c.publishLayout("layout-derby-night");
    expect(theme.layoutRef).toBe("layout-derby-night@3");
    const rb = await c.rollbackLayout("layout-derby-night", 1);
    expect(rb.version).toBe(4);
    expect((await c.listLayoutVersions("layout-derby-night"))[0]?.version).toBe(4);
  });
  it("blocks publishing a blocks layout without queue-status", async () => {
    const c = mock();
    const l = await c.getLayout("layout-concert-hall");
    const doc = structuredClone(l.draft);
    if (!doc.page) throw new Error("page expected");
    for (const r of ["header", "main", "aside", "footer"] as const) {
      doc.page[r] = doc.page[r].filter((b) => b.type !== "queue-status");
    }
    await c.putLayoutDraft(l.id, doc);
    await expect(c.publishLayout(l.id)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
  it("rejects unsupported and oversize uploads", async () => {
    const c = mock();
    await expect(
      c.uploadAsset(new File(["x"], "a.gif", { type: "image/gif" }), "logo"),
    ).rejects.toMatchObject({ status: 415 });
    const big = new File([new Uint8Array(500 * 1024)], "a.png", { type: "image/png" });
    await expect(c.uploadAsset(big, "logo")).rejects.toMatchObject({ status: 413 });
  });
});
