import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createTryPassMemory, type DecisionRecord } from "@flowgate/connector-core";
import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import { All, Controller, type INestApplication, Module, Res, type Type } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import request from "supertest";
import vectors from "../../connector-core/test/vectors/decisions.json" with { type: "json" };
import { FlowGateModule, type FlowGateModuleOptions, FlowGateVisitor } from "../src/index.ts";

export { vectors };
export type Platform = "express" | "fastify";
export const PLATFORMS: Platform[] = ["express", "fastify"];
export const APP_MARKER = "app-handler-reached";

/** Fake Front API whose answers are set per test case. */
export interface FrontApiState {
  consume: "ok" | "already_used" | "unavailable" | "forbidden";
  cancel: boolean;
  consumed: string[];
  cancelled: Array<{ rid: string; qid: string }>;
  /** Answer to `POST /v1/rooms/{rid}/try-pass`; `timeout` never answers. */
  tryPass: TryPassPort;
  tryPassCalls: Array<{ rid: string; url: string; ua: string; idh?: string }>;
}
export type TryPassPort =
  | { result: "pass"; admissionToken: string }
  | { result: "queue" }
  | { result: "timeout" }
  | { result: "http"; status: number }
  | { result: "network" }
  | { result: "bad_response" };
export interface FakeFrontApi {
  url: string;
  state: FrontApiState;
  reset(ports?: { consume?: string; cancel?: boolean; tryPass?: TryPassPort }): void;
  close(): Promise<void>;
}

export async function startFrontApi(): Promise<FakeFrontApi> {
  const DEFAULT_TRY_PASS: TryPassPort = { result: "http", status: 503 };
  const state: FrontApiState = {
    consume: "ok",
    cancel: true,
    consumed: [],
    cancelled: [],
    tryPass: DEFAULT_TRY_PASS,
    tryPassCalls: [],
  };
  const consumeStatus = { ok: 204, already_used: 409, unavailable: 503, forbidden: 403 };
  const server: Server = createServer((req, res) => {
    const m = /^\/v1\/admissions\/([^/]+)\/consume$/.exec(req.url ?? "");
    const c = /^\/v1\/rooms\/([^/]+)\/tickets\/([^/]+)\/cancel$/.exec(req.url ?? "");
    const t = /^\/v1\/rooms\/([^/]+)\/try-pass$/.exec(req.url ?? "");
    if (t) {
      let raw = "";
      req.on("data", (d) => {
        raw += d;
      });
      req.on("end", () => {
        const b = JSON.parse(raw) as { url: string; ua: string; idh?: string };
        state.tryPassCalls.push({
          rid: decodeURIComponent(t[1] as string),
          url: b.url,
          ua: b.ua,
          ...(b.idh ? { idh: b.idh } : {}),
        });
        const p = state.tryPass;
        if (p.result === "timeout") return; // hold the request: the connector aborts it
        if (p.result === "network") return void req.socket.destroy();
        res.statusCode = p.result === "http" ? p.status : 200;
        res.setHeader("content-type", "application/json");
        if (p.result === "pass")
          res.end(
            JSON.stringify({ decision: "pass", admissionToken: p.admissionToken, expiresIn: 60 }),
          );
        else if (p.result === "queue")
          res.end(JSON.stringify({ decision: "queue", queueUrl: "https://ignored" }));
        else if (p.result === "bad_response") res.end("{}");
        else res.end();
      });
      return;
    }
    req.resume();
    if (m) {
      state.consumed.push(decodeURIComponent(m[1] as string));
      res.statusCode = consumeStatus[state.consume];
    } else if (c) {
      state.cancelled.push({
        rid: decodeURIComponent(c[1] as string),
        qid: decodeURIComponent(c[2] as string),
      });
      res.statusCode = state.cancel ? 204 : 500;
    } else res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    reset(ports = {}) {
      state.consume = (ports.consume ?? "ok") as FrontApiState["consume"];
      state.cancel = ports.cancel ?? true;
      state.consumed = [];
      state.cancelled = [];
      state.tryPass = ports.tryPass ?? DEFAULT_TRY_PASS;
      state.tryPassCalls = [];
    },
    close: () =>
      new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

/** Test-only response header carrying what `@FlowGateVisitor()` injected (JSON; absent when undefined). */
export const VISITOR_ECHO_HEADER = "x-test-visitor";

/** Express `res` has `setHeader`, Fastify's `reply` has `header`. */
type EchoRes = {
  setHeader?: (k: string, v: string) => unknown;
  header?: (k: string, v: string) => unknown;
};
function echo(res: EchoRes, visitor: FlowGateVisitor | undefined): void {
  if (!visitor) return;
  const v = JSON.stringify(visitor);
  if (res.setHeader) res.setHeader(VISITOR_ECHO_HEADER, v);
  else res.header?.(VISITOR_ECHO_HEADER, v);
}

@Controller()
class CatchAllExpress {
  @All("{*path}")
  any(
    @FlowGateVisitor() visitor: FlowGateVisitor | undefined,
    @Res({ passthrough: true }) res: EchoRes,
  ): string {
    echo(res, visitor);
    return APP_MARKER;
  }
}

@Controller()
class CatchAllFastify {
  @All("*")
  any(
    @FlowGateVisitor() visitor: FlowGateVisitor | undefined,
    @Res({ passthrough: true }) res: EchoRes,
  ): string {
    echo(res, visitor);
    return APP_MARKER;
  }
}

export interface Harness {
  app: INestApplication;
  records: DecisionRecord[];
  send(req: (typeof vectors.cases)[number]["request"]): Promise<request.Response>;
  close(): Promise<void>;
}

export const USER_HEADER = "x-test-user";

/** Shared try-pass memory of the harness connectors; vector runners clear/seed it per case. */
export const tryPassMemory = createTryPassMemory();

export const baseOptions = (
  frontApiUrl: string,
  records: DecisionRecord[],
): FlowGateModuleOptions => ({
  tryPassMemory,
  integrationId: "tz-web",
  configUrl: "http://127.0.0.1:1/v1/integrations/tz-web/config",
  readKey: "read",
  jwksUrl: "http://127.0.0.1:1/jwks.json",
  integrationKeys: vectors.keys.integrationKeys as FlowGateModuleOptions["integrationKeys"],
  pepper: Buffer.from(vectors.keys.pepperHex, "hex"),
  bootstrapConfig: vectors.snapshot as unknown as IntegrationConfigSnapshot,
  pinnedJwks: vectors.keys.admission.jwks.keys,
  frontApiBaseUrl: frontApiUrl,
  poll: false,
  logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  onDecision: (r) => records.push(r),
  getUserId: (req) => {
    const h = req.headers[USER_HEADER];
    return typeof h === "string" ? h : undefined;
  },
});

export async function startNest(
  platform: Platform,
  options: FlowGateModuleOptions,
  records: DecisionRecord[],
  rootModule?: Type<unknown>,
): Promise<Harness> {
  @Module({
    imports: [rootModule ?? FlowGateModule.forRoot(options)],
    controllers: [platform === "express" ? CatchAllExpress : CatchAllFastify],
  })
  class AppModule {}
  const app =
    platform === "express"
      ? await NestFactory.create(AppModule, new ExpressAdapter(), { logger: false })
      : await NestFactory.create(AppModule, new FastifyAdapter({ trustProxy: true }), {
          logger: false,
        });
  if (platform === "express") {
    (app as unknown as { set(k: string, v: unknown): void }).set("trust proxy", true);
  }
  await app.init();
  if (platform === "fastify") await app.getHttpAdapter().getInstance().ready();
  return {
    app,
    records,
    async send(r) {
      const u = new URL(r.url);
      let t = request(app.getHttpServer()).get(`${u.pathname}${u.search}`);
      t = t.set("host", u.host).set("x-forwarded-proto", u.protocol.slice(0, -1));
      const headers = r.headers as unknown as Record<string, string>;
      for (const [k, v] of Object.entries(headers)) t = t.set(k, v);
      if (r.userId) t = t.set(USER_HEADER, r.userId);
      const cookies = Object.entries(r.cookies as Record<string, string>);
      if (cookies.length) t = t.set("cookie", cookies.map(([k, v]) => `${k}=${v}`).join("; "));
      t = t.redirects(0);
      return t;
    },
    close: () => app.close(),
  };
}
