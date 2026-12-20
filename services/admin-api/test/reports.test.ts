import { makePool } from "@flowgate/db";
import type { RoomReport } from "@flowgate/protocol";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csvField, csvRow } from "../src/reports/csv.ts";
import { weightedPercentile } from "../src/reports/reports.service.ts";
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

const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();

async function mkRoom(over: Record<string, unknown> = {}): Promise<string> {
  const id = uid("rep");
  expect((await api.call("POST", "/rooms", "roomEditor", roomBody(id, over))).status).toBe(201);
  return id;
}

async function seedMinutes(rid: string) {
  const rows = [
    // minute, enq, red, can, comp, pow, cap, rule, queue, theta, target, eff, throttled, p50, p95
    [0, 100, 0, 1, 0, 2, 1, 3, 100, 5, 600, 600, 0, null, null],
    [1, 200, 60, 2, 10, 0, 0, 0, 240, 9, 600, 540.5, 4, 30, 80],
    [2, 50, 540, 0, 400, 0, 0, 1, 90, 12, 600, 570, 0, 50, 120],
  ];
  for (const r of rows)
    await pool.query(
      `INSERT INTO room_stats_minute (room_id, minute, enqueued, redeemed, cancelled, completed,
         rejected_pow, rejected_captcha, rejected_rule, queue_size, theta, outflow_target,
         outflow_eff, redeem_throttled, wait_p50_s, wait_p95_s)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [rid, iso(r[0] as number), ...r.slice(1)],
    );
}

describe("csv helpers", () => {
  it("quotes per RFC 4180", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField(null)).toBe("");
    expect(csvField(12.5)).toBe("12.5");
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("line\nbreak")).toBe('"line\nbreak"');
    expect(csvField("cr\rx")).toBe('"cr\rx"');
    expect(csvRow(["a", null, "b,c"])).toBe('a,,"b,c"\r\n');
  });
  it("weighted percentile", () => {
    expect(weightedPercentile([], 0.5)).toBeNull();
    expect(weightedPercentile([[10, 0]], 0.5)).toBeNull();
    expect(
      weightedPercentile(
        [
          [30, 60],
          [50, 540],
        ],
        0.5,
      ),
    ).toBe(50);
    expect(
      weightedPercentile(
        [
          [30, 90],
          [50, 10],
        ],
        0.5,
      ),
    ).toBe(30);
    expect(
      weightedPercentile(
        [
          [30, 95],
          [50, 5],
        ],
        0.95,
      ),
    ).toBe(30);
    expect(
      weightedPercentile(
        [
          [30, 94],
          [50, 6],
        ],
        0.95,
      ),
    ).toBe(50);
  });
});

describe("GET /rooms/:id/report", () => {
  it("sums the per-minute rows and approximates waits from them", async () => {
    const rid = await mkRoom();
    await seedMinutes(rid);
    const r = await api.call("GET", `/rooms/${rid}/report`, "viewer");
    expect(r.status).toBe(200);
    const rep = r.body as RoomReport;
    expect(rep.rid).toBe(rid);
    expect(rep.from).toBeNull();
    expect(rep.totals).toEqual({
      enqueued: 350,
      redeemed: 600,
      cancelled: 3,
      completed: 410,
      rejected: 7,
      peakQueueSize: 240,
    });
    expect(rep.waitSec).toEqual({ p50: 50, p95: 120, max: 120 });
    expect(rep.minutes).toHaveLength(3);
    expect(rep.minutes[1]).toMatchObject({
      roomId: rid,
      minute: iso(1),
      outflowEffectivePerMin: 540.5,
      outflowTargetPerMin: 600,
      redeemThrottled: 4,
      waitP50Sec: 30,
      waitP95Sec: 80,
      theta: 9,
    });
    expect(rep.minutes[0]).toMatchObject({ waitP50Sec: null, waitP95Sec: null });
  });

  it("filters by from/to", async () => {
    const rid = await mkRoom();
    await seedMinutes(rid);
    const r = await api.call("GET", `/rooms/${rid}/report?from=${iso(1)}&to=${iso(1)}`, "viewer");
    expect(r.body.from).toBe(iso(1));
    expect(r.body.totals).toMatchObject({ enqueued: 200, redeemed: 60 });
    expect(r.body.minutes).toHaveLength(1);
    expect((await api.call("GET", `/rooms/${rid}/report?from=zzz`, "viewer")).status).toBe(422);
    expect(
      (await api.call("GET", `/rooms/${rid}/report?from=${iso(2)}&to=${iso(1)}`, "viewer")).status,
    ).toBe(422);
  });

  it("uses queue_item_archive for exact wait percentiles when present", async () => {
    const rid = await mkRoom();
    await seedMinutes(rid);
    // waits 1..100 s for 100 redeemed visitors, plus one still waiting and one cancelled
    for (let w = 1; w <= 100; w++)
      await pool.query(
        `INSERT INTO queue_item_archive (room_id, qid, k, enq_at, redeemed_at, status)
         VALUES ($1,$2,$3,$4,$5,'redeemed')`,
        [rid, `q${w}`, w, iso(0), new Date(T0 + w * 1000).toISOString()],
      );
    await pool.query(
      `INSERT INTO queue_item_archive (room_id, qid, k, enq_at, status) VALUES ($1,'qw',500,$2,'waiting')`,
      [rid, iso(0)],
    );
    const r = await api.call("GET", `/rooms/${rid}/report`, "operator");
    expect(r.body.waitSec).toEqual({ p50: 50, p95: 95, max: 100 });
  });

  it("needs reports.read; unknown room → 404; no data → zeros and null waits", async () => {
    const rid = await mkRoom();
    expect((await api.call("GET", `/rooms/${rid}/report`, "layoutEditor")).status).toBe(403);
    expect((await api.call("GET", `/rooms/${rid}/report`, null)).status).toBe(401);
    expect((await api.call("GET", "/rooms/nope-room/report", "viewer")).status).toBe(404);
    const r = await api.call("GET", `/rooms/${rid}/report`, "roomEditor");
    expect(r.body.totals).toEqual({
      enqueued: 0,
      redeemed: 0,
      cancelled: 0,
      completed: 0,
      rejected: 0,
      peakQueueSize: 0,
    });
    expect(r.body.waitSec).toEqual({ p50: null, p95: null, max: null });
    expect(r.body.minutes).toEqual([]);
  });
});

describe("GET /rooms/:id/report.csv", () => {
  it("streams a header and one CRLF row per minute with ISO times", async () => {
    const rid = await mkRoom();
    await seedMinutes(rid);
    const res = await api.app.inject({
      method: "GET",
      url: `/admin/v1/rooms/${rid}/report.csv`,
      headers: { authorization: "Bearer tok-viewer" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/csv/);
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="${rid}-report.csv"`);
    const lines = res.body.split("\r\n");
    expect(lines.at(-1)).toBe("");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(
      "roomId,minute,enqueued,redeemed,cancelled,completed,rejectedPow,rejectedCaptcha,rejectedRule,queueSize,theta,outflowTargetPerMin,outflowEffectivePerMin,redeemThrottled,waitP50Sec,waitP95Sec",
    );
    expect(lines[1]).toBe(`${rid},${iso(0)},100,0,1,0,2,1,3,100,5,600,600,0,,`);
    expect(lines[2]).toBe(`${rid},${iso(1)},200,60,2,10,0,0,0,240,9,600,540.5,4,30,80`);
  });

  it("pages through more rows than one page and honours from/to", async () => {
    const rid = await mkRoom();
    await pool.query(
      `INSERT INTO room_stats_minute (room_id, minute, enqueued)
       SELECT $1, $2::timestamptz + (n || ' minutes')::interval, n FROM generate_series(0, 2499) n`,
      [rid, iso(0)],
    );
    const get = (q = "") =>
      api.app.inject({
        method: "GET",
        url: `/admin/v1/rooms/${rid}/report.csv${q}`,
        headers: { authorization: "Bearer tok-operator" },
      });
    const all = (await get()).body.trimEnd().split("\r\n");
    expect(all).toHaveLength(2501);
    expect(new Set(all).size).toBe(2501);
    const part = (await get(`?from=${iso(10)}&to=${iso(19)}`)).body.trimEnd().split("\r\n");
    expect(part).toHaveLength(11);
  });

  it("errors before streaming: 404, 403, 422 are problem+json", async () => {
    const rid = await mkRoom();
    const bad = await api.call("GET", "/rooms/nope-room/report.csv", "viewer");
    expect(bad.status).toBe(404);
    expect(bad.body.code).toBe("NOT_FOUND");
    expect((await api.call("GET", `/rooms/${rid}/report.csv`, "layoutEditor")).status).toBe(403);
    expect((await api.call("GET", `/rooms/${rid}/report.csv?to=bad`, "viewer")).status).toBe(422);
  });
});

describe("GET /backend-health", () => {
  it("lists back ends with the rooms of this tenant that follow them", async () => {
    const backend = uid("be");
    const dyn = (b: string) => ({
      backend: b,
      minPerMin: 120,
      maxPerMin: 1200,
      increasePct: 10,
      decreaseFactor: 0.7,
      stepSec: 30,
      sloP95Ms: 800,
      sloErrorRate: 0.02,
      staleAfterSec: 60,
    });
    const a = await mkRoom({ dynamicOutflow: dyn(backend) });
    const b = await mkRoom({ dynamicOutflow: dyn(backend) });
    await mkRoom({ dynamicOutflow: dyn("another-backend") });
    await mkRoom();
    await pool.query(
      "INSERT INTO backend_health (backend, p95_ms, error_rate, window_sec, at) VALUES ($1, 420, 0.015, 60, $2)",
      [backend, iso(0)],
    );
    const r = await api.call("GET", "/backend-health", "viewer");
    expect(r.status).toBe(200);
    const mine = r.body.find((h: { backend: string }) => h.backend === backend);
    expect(mine).toEqual({
      backend,
      p95Ms: 420,
      errorRate: 0.015,
      at: iso(0),
      roomIds: [a, b].sort(),
    });
    expect((await api.call("GET", "/backend-health", null)).status).toBe(401);
  });
});
