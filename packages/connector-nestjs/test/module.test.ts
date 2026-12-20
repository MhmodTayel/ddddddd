import type { DecisionRecord } from "@flowgate/connector-core";
import { Inject, Injectable, Module } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FLOWGATE_CONNECTOR,
  type FlowGateConnector,
  FlowGateModule,
  type FlowGateModuleOptions,
} from "../src/index.ts";
import {
  APP_MARKER,
  baseOptions,
  type FakeFrontApi,
  PLATFORMS,
  type Platform,
  startFrontApi,
  startNest,
} from "./harness.ts";

let front: FakeFrontApi;
beforeAll(async () => {
  front = await startFrontApi();
});
afterAll(() => front.close());

const nav = (app: { getHttpServer(): unknown }, headers: Record<string, string> = {}) =>
  request(app.getHttpServer() as never)
    .get("/item/1")
    .set({ host: "tazkarti.com", "x-forwarded-proto": "https", accept: "text/html", ...headers })
    .redirects(0);

describe.each(PLATFORMS)("FlowGateModule on %s", (platform: Platform) => {
  it("fails closed with 503 when the connector errors (enforce)", async () => {
    const records: DecisionRecord[] = [];
    const h = await startNest(
      platform,
      {
        ...baseOptions(front.url, records),
        getUserId: () => {
          throw new Error("boom");
        },
      },
      records,
    );
    try {
      const res = await nav(h.app);
      expect(res.status).toBe(503);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toEqual({ code: "CONNECTOR_ERROR" });
    } finally {
      await h.close();
    }
  });

  it("lets the request through when the connector errors in shadow mode", async () => {
    const records: DecisionRecord[] = [];
    const h = await startNest(
      platform,
      {
        ...baseOptions(front.url, records),
        mode: "shadow",
        getUserId: () => {
          throw new Error("boom");
        },
      },
      records,
    );
    try {
      const res = await nav(h.app);
      expect(res.status).toBe(200);
      expect(res.text).toBe(APP_MARKER);
    } finally {
      await h.close();
    }
  });

  it("forRootAsync builds the options from injected config; the connector is injectable", async () => {
    const records: DecisionRecord[] = [];
    const base = baseOptions(front.url, records);
    @Injectable()
    class Cfg {
      options(): FlowGateModuleOptions {
        return { ...base, mode: "shadow" };
      }
    }
    @Module({ providers: [Cfg], exports: [Cfg] })
    class CfgModule {}
    let injected: FlowGateConnector | undefined;
    @Injectable()
    class Probe {
      constructor(@Inject(FLOWGATE_CONNECTOR) c: FlowGateConnector) {
        injected = c;
      }
    }
    @Module({
      imports: [
        FlowGateModule.forRootAsync({
          imports: [CfgModule],
          inject: [Cfg],
          useFactory: (c: Cfg) => c.options(),
        }),
      ],
      providers: [Probe],
    })
    class Mod {}
    const h = await startNest(platform, base, records, Mod);
    try {
      expect(injected?.mode).toBe("shadow");
      const res = await nav(h.app);
      expect(res.status).toBe(200);
      expect(injected?.counters()).toEqual([
        { mode: "shadow", decision: "redirect", rid: "match-1", reason: "no_session", count: 1 },
      ]);
    } finally {
      await h.close();
    }
  });
});
