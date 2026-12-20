import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HTTP_BUCKETS } from "../src/metrics.ts";
import { startMetricsServer } from "../src/metricsServer.ts";
import {
  CF,
  cleanupRoom,
  ctlTick,
  doEnqueue,
  type Env,
  publishState,
  seedRoom,
  setupEnv,
} from "./helpers.ts";

let env: Env;
const rids: string[] = [];
beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  for (const r of rids) await cleanupRoom(env, r);
  await env.close();
});

interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}
/** Parses Prometheus text exposition (no escapes needed for our label values). */
function parse(text: string): { samples: Sample[]; types: Map<string, string> } {
  const samples: Sample[] = [];
  const types = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line.startsWith("# TYPE ")) {
      const [, , name, type] = line.split(" ");
      types.set(name as string, type as string);
    } else if (line && !line.startsWith("#")) {
      const m = /^([a-z_:][a-z0-9_:]*)(?:\{(.*)\})? (\S+)$/.exec(line);
      expect(m, `unparsable line: ${line}`).not.toBeNull();
      const labels: Record<string, string> = {};
      for (const kv of (m?.[2] ?? "").matchAll(/(\w+)="([^"]*)"/g))
        labels[kv[1] as string] = kv[2] as string;
      samples.push({ name: m?.[1] as string, labels, value: Number(m?.[3]) });
    }
  }
  return { samples, types };
}
const find = (ss: Sample[], name: string, labels: Record<string, string>) =>
  ss.find((s) => s.name === name && Object.entries(labels).every(([k, v]) => s.labels[k] === v));

describe("front metrics (doc 60 §5.1)", () => {
  it("exposes the contract names, types and labels", async () => {
    const s = await seedRoom(env, {}, "pre");
    rids.push(s.rid);
    const e = await doEnqueue(env, s.rid);
    expect(e.res.statusCode).toBe(201);
    // Same challenge + key again → existing.
    const again = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: e.headers,
      payload: {
        challenge: e.challenge,
        solution: e.solution,
        target: "https://tazkarti.example/book/event-1?x=1",
        idempotencyKey: e.idempotencyKey,
      },
    });
    expect(again.statusCode).toBe(200); // same challenge + key → the existing item
    const bad = await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/enqueue`,
      headers: e.headers,
      payload: {
        challenge: "garbage",
        solution: "1",
        target: "https://tazkarti.example/book/",
        idempotencyKey: "k",
      },
    });
    expect(bad.statusCode).toBe(403); // CHALLENGE_FAILED
    await env.app.inject({ url: `/v1/rooms/${s.rid}/info` });
    await ctlTick(env, s, { cmd: "queue" });
    await publishState(env, s, { phase: "queue" });
    await env.app.inject({ url: `/v1/rooms/${s.rid}/state` });
    await env.app.inject({ url: "/v1/rooms/ghost-room-9/info" });
    await env.app.inject({
      method: "POST",
      url: `/v1/rooms/${s.rid}/redeem`,
      payload: { ticket: "x" },
    });
    // A room with no state published → fail-closed no_state.
    const s2 = await seedRoom(env, {}, "pre");
    rids.push(s2.rid);
    await env.app.inject({ url: `/v1/rooms/${s2.rid}/info` });
    expect((await env.app.inject({ url: `/v1/rooms/${s2.rid}/state` })).statusCode).toBe(503);

    const { samples, types } = parse(env.app.metrics.render());
    expect(types.get("flowgate_http_requests_total")).toBe("counter");
    expect(types.get("flowgate_http_request_duration_seconds")).toBe("histogram");
    expect(types.get("flowgate_enqueue_total")).toBe("counter");
    expect(types.get("flowgate_redeem_total")).toBe("counter");
    expect(types.get("flowgate_fail_closed_total")).toBe("counter");
    expect(types.get("flowgate_redis_command_duration_seconds")).toBe("histogram");
    expect(types.get("flowgate_redis_errors_total")).toBe("counter");
    expect(types.get("flowgate_identity_total")).toBe("counter");

    expect(
      find(samples, "flowgate_http_requests_total", {
        route: "/v1/rooms/:rid/info",
        method: "GET",
        status: "200",
      })?.value,
    ).toBeGreaterThanOrEqual(2);
    expect(find(samples, "flowgate_enqueue_total", { rid: s.rid, result: "ok" })?.value).toBe(1);
    expect(find(samples, "flowgate_enqueue_total", { rid: s.rid, result: "existing" })?.value).toBe(
      1,
    );
    expect(
      find(samples, "flowgate_enqueue_total", { rid: s.rid, result: "challenge_failed" })?.value,
    ).toBe(1);
    expect(
      find(samples, "flowgate_fail_closed_total", { rid: s2.rid, reason: "no_state" })?.value,
    ).toBe(1);
    // Unknown room ids never become label values.
    expect(samples.some((x) => x.labels.rid === "ghost-room-9")).toBe(false);
    expect(find(samples, "flowgate_redeem_total", { rid: s.rid, result: "invalid" })?.value).toBe(
      1,
    );

    // Histogram: stated buckets, cumulative, +Inf == count.
    const route = "/v1/rooms/:rid/info";
    const buckets = samples.filter(
      (x) => x.name === "flowgate_http_request_duration_seconds_bucket" && x.labels.route === route,
    );
    expect(buckets.map((b) => b.labels.le)).toEqual([...HTTP_BUCKETS.map(String), "+Inf"]);
    expect(HTTP_BUCKETS[0]).toBe(0.005);
    expect(HTTP_BUCKETS.at(-1)).toBe(2.5);
    for (let i = 1; i < buckets.length; i++)
      expect((buckets[i] as Sample).value).toBeGreaterThanOrEqual((buckets[i - 1] as Sample).value);
    const count = find(samples, "flowgate_http_request_duration_seconds_count", { route });
    expect(buckets.at(-1)?.value).toBe(count?.value);
    expect(
      find(samples, "flowgate_redis_command_duration_seconds_count", {
        instance: "default",
        script: "enqueue",
      })?.value,
    ).toBe(2); // the first enqueue and the idempotent retry
  });

  it("is not served on the public port but on the metrics listener", async () => {
    expect((await env.app.inject({ url: "/metrics" })).statusCode).toBe(404);
    const server = await startMetricsServer(env.app.metrics, 0);
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("# TYPE flowgate_enqueue_total counter");
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    } finally {
      server.close();
    }
    void CF;
  });
});
