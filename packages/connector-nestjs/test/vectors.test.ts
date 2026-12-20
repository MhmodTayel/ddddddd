import type { DecisionRecord } from "@flowgate/connector-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  APP_MARKER,
  baseOptions,
  type FakeFrontApi,
  type Harness,
  PLATFORMS,
  startFrontApi,
  startNest,
  tryPassMemory,
  VISITOR_ECHO_HEADER,
  vectors,
} from "./harness.ts";

type Expect = {
  decision: Record<string, unknown> & { type: string };
  consumed?: string[];
  cancelled?: unknown[];
  tryPass?: unknown[];
  visitor?: unknown;
};

/** Fresh connector memory per case, plus the case's preloaded last try-pass answer (Review H1). */
function seedMemory(c: (typeof vectors.cases)[number]): void {
  tryPassMemory.clear();
  const m = (c as { memory?: { rid: string; answer: "pass" | "queue"; ageSec: number } }).memory;
  if (m) tryPassMemory.set(m.rid, m.answer, vectors.nowSec - m.ageSec);
}

const flowgateHeaders = (h: Record<string, unknown>) =>
  Object.keys(h).filter((k) => k.startsWith("x-flowgate") || k === "location");

const setCookies = (res: { headers: Record<string, unknown> }): string[] =>
  ([] as string[]).concat((res.headers["set-cookie"] as string[] | string | undefined) ?? []);

let front: FakeFrontApi;
beforeAll(async () => {
  front = await startFrontApi();
  vi.useFakeTimers({ toFake: ["Date"], now: vectors.nowSec * 1000 });
});
afterAll(async () => {
  vi.useRealTimers();
  await front.close();
});

for (const platform of PLATFORMS) {
  describe(`NestJS on ${platform}: enforce mode passes the shared decision vectors`, () => {
    let h: Harness;
    beforeAll(async () => {
      const records: DecisionRecord[] = [];
      h = await startNest(
        platform,
        { ...baseOptions(front.url, records), mode: "enforce" },
        records,
      );
    });
    afterAll(() => h.close());

    for (const c of vectors.cases) {
      it(c.name, async () => {
        const ports = (c as { ports?: Parameters<FakeFrontApi["reset"]>[0] }).ports;
        front.reset(ports);
        seedMemory(c);
        const exp = c.expect as unknown as Expect;
        const d = exp.decision;
        const res = await h.send(c.request);
        const headers = (d.responseHeaders ?? {}) as Record<string, string>;

        switch (d.type) {
          case "redirect":
          case "ajax-queue":
          case "native-queue":
            expect(res.status).toBe(d.status);
            if (d.type === "redirect") expect(res.headers.location).toBe(d.location);
            if (d.type === "native-queue") expect(res.body).toEqual(d.body);
            expect(res.text).not.toContain(APP_MARKER);
            break;
          case "fail-closed":
            expect(res.status).toBe(503);
            expect(res.text).not.toContain(APP_MARKER);
            break;
          case "pass":
          case "cancel":
          case "ignore":
            expect(res.status).toBe(200);
            expect(res.text).toBe(APP_MARKER);
            break;
        }
        for (const [k, v] of Object.entries(headers)) expect(res.headers[k]).toBe(v);
        expect(setCookies(res)).toEqual((d.setCookies as string[] | undefined) ?? []);
        if (d.type === "ignore") expect(flowgateHeaders(res.headers)).toEqual([]);
        // `@FlowGateVisitor()` reaches the handler exactly when the connector let the request in.
        if (d.type === "pass" || d.type === "ignore") {
          const echoed = res.headers[VISITOR_ECHO_HEADER] as string | undefined;
          expect(echoed ? JSON.parse(echoed) : undefined).toEqual(exp.visitor);
        }
        expect(front.state.consumed).toEqual(exp.consumed ?? []);
        expect(front.state.cancelled).toEqual(exp.cancelled ?? []);
        expect(front.state.tryPassCalls).toEqual(exp.tryPass ?? []);
        expect(h.records.at(-1)?.decision).toBe(d.type);
      });
    }
  });

  describe(`NestJS on ${platform}: shadow mode`, () => {
    let shadow: Harness;
    let enforce: Harness;
    beforeAll(async () => {
      const sr: DecisionRecord[] = [];
      const er: DecisionRecord[] = [];
      shadow = await startNest(platform, { ...baseOptions(front.url, sr), mode: "shadow" }, sr);
      enforce = await startNest(platform, { ...baseOptions(front.url, er), mode: "enforce" }, er);
    });
    afterAll(async () => {
      await shadow.close();
      await enforce.close();
    });

    for (const c of vectors.cases) {
      it(`${c.name}: no side effects, same decision as enforce`, async () => {
        const ports = (c as { ports?: Parameters<FakeFrontApi["reset"]>[0] }).ports;
        front.reset(ports);
        tryPassMemory.clear();
        const res = await shadow.send(c.request);
        // Nothing applied: the app handler always answers, with no cookie or flowgate header.
        expect(res.status).toBe(200);
        expect(res.text).toBe(APP_MARKER);
        expect(setCookies(res)).toEqual([]);
        expect(flowgateHeaders(res.headers)).toEqual([]);
        expect(front.state.consumed).toEqual([]);
        expect(front.state.cancelled).toEqual([]);
        expect(front.state.tryPassCalls).toEqual([]); // shadow never calls try-pass

        // Enforce on identical input (Front API healthy: shadow never calls it and assumes ok).
        front.reset();
        tryPassMemory.clear();
        await enforce.send(c.request);
        const shadowed = (c as { shadow?: { decision: string; reason: string } }).shadow;
        expect({ ...shadow.records.at(-1), mode: "x" }).toEqual({
          ...enforce.records.at(-1),
          mode: "x",
          ...shadowed,
        });
        expect(shadow.records.at(-1)?.mode).toBe("shadow");
      });
    }
  });
}
