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
  it("maps 428 to PRECONDITION_REQUIRED and calls onUnauthenticated on 401", async () => {
    expect(parseProblem(428, "application/problem+json", { title: "x" }).code).toBe(
      "PRECONDITION_REQUIRED",
    );
    expect(codeFromStatus(428)).toBe("PRECONDITION_REQUIRED");
    const lost: string[] = [];
    const { f } = fakeFetch({
      status: 401,
      body: { title: "no", code: "UNAUTHENTICATED" },
      ct: "application/problem+json",
    });
    const c = new HttpAdminClient({
      baseUrl: "",
      getToken: async () => "t",
      onUnauthenticated: () => lost.push("401"),
      fetch: f,
    });
    await expect(c.me()).rejects.toMatchObject({ status: 401, isUnauthenticated: true });
    expect(lost).toEqual(["401"]);
  });
  it("awaits an async token provider (SSO refresh) before each request", async () => {
    const { calls, f } = fakeFetch({ status: 200, body: {} });
    let n = 0;
    const c = new HttpAdminClient({
      baseUrl: "",
      getToken: async () => `tok-${++n}`,
      fetch: f,
    });
    await c.me();
    await c.me();
    const auth = calls.map((x) => (x.init.headers as Record<string, string>).authorization);
    expect(auth).toEqual(["Bearer tok-1", "Bearer tok-2"]);
  });
  it("matches the wave-4 contract paths, methods and If-Match", async () => {
    const { calls, f } = fakeFetch({ status: 200, body: {} });
    const c = new HttpAdminClient({ baseUrl: "http://api", getToken: () => "t", fetch: f });
    await c.listRedisInstances();
    await c.lookupVisitor("r 1", "q/1");
    await c.cancelVisitor("r1", "q1", { reason: "dup" });
    await c.listIntegrations();
    await c.createIntegration({ id: "w", name: "W", hmacKid: "k", queueBaseUrl: "https://q.x" });
    await c.getIntegration("w");
    await c.patchIntegration("w", { name: "W2" }, 7);
    await c.publishIntegration("w");
    await c.rotateReadKey("w");
    await c.listIntegrationVersions("w");
    const seen = calls.map((x) => `${x.init.method} ${x.url.replace("http://api/admin/v1", "")}`);
    expect(seen).toEqual([
      "GET /redis-instances",
      "GET /rooms/r%201/visitors/q%2F1",
      "POST /rooms/r1/visitors/q1/cancel",
      "GET /integrations",
      "POST /integrations",
      "GET /integrations/w",
      "PATCH /integrations/w",
      "POST /integrations/w/publish",
      "POST /integrations/w/read-key",
      "GET /integrations/w/versions",
    ]);
    expect(calls[2]?.init.body).toBe('{"reason":"dup"}');
    const patchHeaders = calls[6]?.init.headers as Record<string, string>;
    expect(patchHeaders["if-match"]).toBe('"7"');
    expect(calls[6]?.init.body).toBe('{"name":"W2"}');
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
  it("seeds 4 rooms in different phases", async () => {
    const { items } = await mock().listRooms();
    expect(items.map((r) => r.phase).sort()).toEqual([null, "dormant", "pre", "queue"].sort());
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

  it("pins rooms to Valkey instances and locks live rooms (409)", async () => {
    const c = mock();
    const inst = await c.listRedisInstances();
    expect(inst.map((i) => i.name)).toEqual(["default", "tickets-hot", "tickets-eu"]);
    expect(inst.find((i) => i.name === "default")?.roomCount).toBe(2);
    expect(inst.find((i) => i.name === "tickets-eu")?.pingMs).toBeNull();
    const live = await c.getRoom("egypt-morocco");
    await expect(
      c.patchRoom("egypt-morocco", { redisInstance: "tickets-hot" }, live.revision),
    ).rejects.toMatchObject({ status: 409 });
    const draft = await c.getRoom("jazz-night"); // draft room: free to move
    const moved = await c.patchRoom("jazz-night", { redisInstance: "default" }, draft.revision);
    expect(moved.draft.redisInstance).toBe("default");
    await expect(
      c.patchRoom("jazz-night", { redisInstance: "nope" }, moved.revision),
    ).rejects.toMatchObject({ status: 422 });
  });
  it("answers 428 without a revision and reports publishedDraft / statePublished", async () => {
    const c = mock();
    const r = await c.getRoom("egypt-morocco");
    expect(r.publishedDraft?.id).toBe("egypt-morocco");
    expect((await c.getRoom("jazz-night")).publishedDraft).toBeNull();
    await expect(c.patchRoom("egypt-morocco", { tickMs: 500 }, Number.NaN)).rejects.toMatchObject({
      status: 428,
      code: "PRECONDITION_REQUIRED",
    });
    const cup = await c.getLive("cup-final");
    expect(cup.statePublished).toBe(false);
    expect(cup.redisInstance).toBe("tickets-hot");
    await c.publishRoom("cup-final");
    expect((await c.getLive("cup-final")).statePublished).toBe(true);
  });
  it("rejects a redeem bucket under one token (422 bucket.capacity)", async () => {
    const c = mock();
    const r = await c.getRoom("jazz-night");
    const e = (await c
      .patchRoom("jazz-night", { outflowPerMin: 5, bucketBurstSec: 10 }, r.revision)
      .catch((x) => x)) as AdminApiError;
    expect(e.issues.map((i) => i.path)).toContain("bucket.capacity");
  });
  it("looks up and cancels visitors with a mandatory reason", async () => {
    const c = mock();
    const w = await c.lookupVisitor("egypt-morocco", "q-7f3a91c2d0");
    expect(w).toMatchObject({ status: "waiting", lane: "cohort", identityBound: true });
    expect((await c.lookupVisitor("egypt-morocco", "nope")).status).toBe("unknown");
    await expect(
      c.cancelVisitor("egypt-morocco", "q-7f3a91c2d0", { reason: "  " }),
    ).rejects.toMatchObject({ status: 422 });
    const done = await c.cancelVisitor("egypt-morocco", "q-7f3a91c2d0", { reason: "duplicate" });
    expect(done.status).toBe("cancelled");
    await expect(
      c.cancelVisitor("egypt-morocco", "q-10c0ffee77", { reason: "x" }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await c.listAudit({ entity: "visitor" })).items[0]?.action).toBe("visitor.cancel");
    await expect(mock("viewer").lookupVisitor("egypt-morocco", "q")).rejects.toMatchObject({
      status: 403,
    });
  });
  it("creates integrations (read key once), patches with If-Match, publishes, rotates", async () => {
    const c = mock();
    expect((await c.listIntegrations()).map((i) => i.id)).toEqual([
      "tazkarti-web",
      "tazkarti-app-api",
    ]);
    const made = await c.createIntegration({
      id: "partner-x",
      name: "Partner X",
      hmacKid: "px-1",
      queueBaseUrl: "https://queue.partner.example",
    });
    expect(made.readKey).toMatch(/^fgrk_[0-9a-f]{48}$/);
    expect(JSON.stringify(made.integration)).not.toContain(made.readKey);
    await expect(
      c.createIntegration({
        id: "partner-x",
        name: "x",
        hmacKid: "k",
        queueBaseUrl: "https://q.x",
      }),
    ).rejects.toMatchObject({ status: 409 });
    const d = await c.getIntegration("partner-x");
    expect(d.dirty).toBe(true);
    const rules = (await c.getIntegration("tazkarti-web")).rules.slice(0, 1);
    const saved = await c.patchIntegration("partner-x", { rules }, d.revision);
    expect(saved.ruleCount).toBe(1);
    await expect(c.patchIntegration("partner-x", { name: "z" }, d.revision)).rejects.toMatchObject({
      status: 409,
    });
    await expect(c.patchIntegration("partner-x", { name: "z" }, Number.NaN)).rejects.toMatchObject({
      status: 428,
    });
    expect((await c.publishIntegration("partner-x")).version).toBe(1);
    expect((await c.getIntegration("partner-x")).dirty).toBe(false);
    expect(await c.listIntegrationVersions("partner-x")).toHaveLength(1);
    const k2 = await c.rotateReadKey("partner-x");
    expect(k2.readKey).not.toBe(made.readKey);
    await expect(
      mock("operator").createIntegration(made.integration as never),
    ).rejects.toMatchObject({
      status: 403,
    });
  });
  it("gates integrations by permission (operator reads, only admin writes/publishes)", async () => {
    const op = mock("operator");
    expect(await op.listIntegrations()).toHaveLength(2);
    await expect(op.publishIntegration("tazkarti-web")).rejects.toMatchObject({ status: 403 });
    await expect(op.rotateReadKey("tazkarti-web")).rejects.toMatchObject({ status: 403 });
    await expect(mock("viewer").listIntegrations()).rejects.toMatchObject({ status: 403 });
  });
});

describe("access rules and abuse (wave 5)", () => {
  it("HttpAdminClient uses the documented paths and no If-Match", async () => {
    const { calls, f } = fakeFetch({ status: 200, body: [] });
    const c = new HttpAdminClient({ baseUrl: "http://api", getToken: () => "t", fetch: f });
    const input = {
      roomId: null,
      priority: 1,
      action: "block" as const,
      conditions: { cidrs: ["1.2.3.4/32"] },
      expiresAt: null,
      note: null,
    };
    await c.listAccessRules("r 1");
    await c.listAccessRules();
    await c.createAccessRule(input);
    await c.updateAccessRule("42", input);
    await c.getAbuse("r 1", { from: "2027-01-01T00:00:00.000Z", to: "2027-01-01T01:00:00.000Z" });
    expect(calls.map((x) => `${x.init.method} ${x.url}`)).toEqual([
      "GET http://api/admin/v1/access-rules?roomId=r+1",
      "GET http://api/admin/v1/access-rules",
      "POST http://api/admin/v1/access-rules",
      "PUT http://api/admin/v1/access-rules/42",
      "GET http://api/admin/v1/rooms/r%201/abuse?from=2027-01-01T00%3A00%3A00.000Z&to=2027-01-01T01%3A00%3A00.000Z",
    ]);
    for (const x of calls) {
      expect((x.init.headers as Record<string, string>)["if-match"]).toBeUndefined();
    }
  });
  it("HttpAdminClient.deleteAccessRule accepts 204 with an empty body", async () => {
    const calls: Call[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const c = new HttpAdminClient({ baseUrl: "", getToken: () => null, fetch: f });
    await expect(c.deleteAccessRule("7")).resolves.toBeUndefined();
    expect(calls[0]?.init.method).toBe("DELETE");
  });

  const m = (role = "admin") => new MockAdminClient({ latencyMs: 0, role });
  const input = {
    roomId: "egypt-morocco",
    priority: 50,
    action: "block" as const,
    conditions: { countries: ["ru"] },
    expiresAt: null,
    note: "  test ",
  };

  it("mock CRUD: create normalises, update replaces, delete removes", async () => {
    const c = m();
    const seeded = (await c.listAccessRules()).length;
    const rec = await c.createAccessRule(input);
    expect(rec.conditions.countries).toEqual(["RU"]);
    expect(rec.note).toBe("test");
    expect(await c.listAccessRules()).toHaveLength(seeded + 1);
    const up = await c.updateAccessRule(rec.id, { ...input, action: "allow", priority: 1 });
    expect(up.action).toBe("allow");
    await c.deleteAccessRule(rec.id);
    expect(await c.listAccessRules()).toHaveLength(seeded);
    await expect(c.deleteAccessRule(rec.id)).rejects.toMatchObject({ status: 404 });
    await expect(c.updateAccessRule(rec.id, input)).rejects.toMatchObject({ status: 404 });
  });
  it("mock room filter returns the room's rules plus tenant-wide ones", async () => {
    const rules = await m().listAccessRules("egypt-morocco");
    expect(rules.every((r) => r.roomId === null || r.roomId === "egypt-morocco")).toBe(true);
    expect(rules.some((r) => r.roomId === null)).toBe(true);
    expect(rules.map((r) => r.priority)).toEqual(
      [...rules.map((r) => r.priority)].sort((a, b) => a - b),
    );
  });
  it("mock answers 422 with issues for invalid rules and unknown rooms", async () => {
    const c = m();
    const e = await c
      .createAccessRule({ ...input, conditions: { cidrs: ["nope"] } })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AdminApiError);
    expect((e as AdminApiError).issues[0]?.path).toBe("conditions.cidrs[0]");
    await expect(c.createAccessRule({ ...input, roomId: "ghost" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(c.createAccessRule({ ...input, conditions: {} })).rejects.toMatchObject({
      status: 422,
    });
  });
  it("mock permissions: rules.read for operators/room editors, rules.write for operators only", async () => {
    await expect(m("viewer").listAccessRules()).rejects.toMatchObject({ status: 403 });
    await expect(m("viewer").getAbuse("egypt-morocco", {})).rejects.toMatchObject({ status: 403 });
    expect(await m("room_editor").listAccessRules()).not.toHaveLength(0);
    await expect(m("room_editor").createAccessRule(input)).rejects.toMatchObject({ status: 403 });
    expect((await m("operator").createAccessRule(input)).id).toBeTruthy();
  });
  it("mock abuse report covers the requested range and caps it at 24 h", async () => {
    const c = m();
    const to = "2027-01-01T10:00:00.000Z";
    const r = await c.getAbuse("egypt-morocco", { from: "2027-01-01T09:00:00.000Z", to });
    expect(r.series.length).toBeGreaterThan(30);
    expect(r.series.every((p) => p.minute >= r.from && p.minute < r.to)).toBe(true);
    expect(r.topPrefixes[0]?.iph).toHaveLength(22);
    await expect(
      c.getAbuse("egypt-morocco", { from: "2026-12-30T00:00:00.000Z", to }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(c.getAbuse("ghost", {})).rejects.toMatchObject({ status: 404 });
  });
});
