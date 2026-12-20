import { randomBytes } from "node:crypto";
import {
  type AdmissionClaims,
  b64uEncode,
  type ConnectorRoomConfig,
  type IntegrationConfigSnapshot,
} from "@flowgate/protocol";
import {
  type ConnectorSecret,
  ed25519FromSeed,
  publicJwk,
  signAdmission,
  signJws,
  verifyConnectorRequest,
} from "@flowgate/protocol/node";
import type { CacheLike, FlowGateEnv } from "../src/index.ts";

export const FRONT = "https://queue.test";
export const admissionKey = ed25519FromSeed(new Uint8Array(32).fill(11), "adm-1");
export const snapshotKey = admissionKey; // the JWKS signs snapshots too (same as the connector's keys())
export const integrationSecret = randomBytes(32);
export const integrationKeys: ConnectorSecret[] = [
  { kid: "ik-1", secret: b64uEncode(integrationSecret), status: "active" },
];
export const PEPPER = "test-pepper";

export const room = (over: Partial<ConnectorRoomConfig> = {}): ConnectorRoomConfig => ({
  rid: "r1",
  enabled: true,
  mode: "scheduled",
  sessionValidityMin: 20,
  sessionMode: "f",
  cookieDomain: null,
  singleUseAdmission: false,
  consumeFailPolicy: "closed",
  identityRequired: false,
  linkedRoomIds: [],
  safetyNet: null,
  ...over,
});

const pathRule = (name: string, prefix: string, action: object) => ({
  name,
  triggers: [
    {
      logic: "and" as const,
      parts: [
        {
          validator: "path",
          operator: "starts-with",
          values: [prefix],
          negate: false,
          ignoreCase: false,
        },
      ],
    },
  ],
  action,
});

export const snapshot = (
  version = 1,
  rooms?: Record<string, ConnectorRoomConfig>,
): IntegrationConfigSnapshot =>
  ({
    v: 1,
    iid: "tz-web",
    version,
    queueBaseUrl: "https://queue.test",
    publishedAt: "2026-12-01T00:00:00Z",
    rooms: rooms ?? {
      r1: room(),
      single: room({ rid: "single", singleUseAdmission: true }),
      ident: room({ rid: "ident", identityRequired: true }),
      sn: room({
        rid: "sn",
        mode: "safety_net",
        safetyNet: { timeoutPolicy: "closed", timeoutSessionMin: 3, tryPassTimeoutMs: 500 },
      }),
    },
    rules: [
      pathRule("static", "/static/", { type: "ignore", rid: "r1" }),
      pathRule("done", "/done", { type: "cancel", rid: "r1" }),
      pathRule("single", "/single/", { type: "queue", rid: "single" }),
      pathRule("ident", "/ident/", { type: "queue", rid: "ident" }),
      pathRule("sn", "/sn/", { type: "queue", rid: "sn" }),
      pathRule("buy", "/buy/", { type: "queue", rid: "r1" }),
    ],
  }) as IntegrationConfigSnapshot;

export const signSnapshot = (s: IntegrationConfigSnapshot, key = snapshotKey): string =>
  signJws(s, { typ: "flowgate-snap+jws", kid: key.kid, privateKey: key.privateKey });

export const token = (over: Partial<AdmissionClaims> = {}): string => {
  const now = Math.floor(Date.now() / 1000);
  return signAdmission(
    {
      rid: "r1",
      qid: "qid1",
      rt: "queue",
      iat: now,
      exp: now + 60,
      tgt: "https://shop.test/buy/1",
      sv: 20,
      sm: "f",
      jti: b64uEncode(randomBytes(16)),
      ...over,
    },
    { kid: admissionKey.kid, privateKey: admissionKey.privateKey },
  );
};

export class FakeCache implements CacheLike {
  store = new Map<string, string>();
  async match(k: string): Promise<Response | undefined> {
    const v = this.store.get(k);
    return v === undefined ? undefined : new Response(v);
  }
  async put(k: string, r: Response): Promise<void> {
    this.store.set(k, await r.text());
  }
}

export interface FrontCall {
  path: string;
  body: string;
  auth: ReturnType<typeof verifyConnectorRequest>;
}

/** Fake control plane + Front API + origin behind one `fetch`. */
export class FakeNet {
  configVersion = 1;
  configBody: string | undefined;
  configDown = false;
  jwksDown = false;
  etag = '"e1"';
  consume: "ok" | "already_used" | "down" = "ok";
  tryPass: () => Response = () => new Response("nope", { status: 500 });
  calls: string[] = [];
  front: FrontCall[] = [];
  configAuth: Array<string | null> = [];

  snapshotFor(v: number): IntegrationConfigSnapshot {
    return snapshot(v);
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    this.calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/.well-known/flowgate-jwks.json") {
      if (this.jwksDown) throw new Error("jwks unreachable");
      return Response.json({ keys: [publicJwk(admissionKey)] });
    }
    if (url.pathname === "/v1/integrations/tz-web/config") {
      if (this.configDown) throw new Error("config unreachable");
      const h = new Headers(init?.headers);
      this.configAuth.push(h.get("authorization"));
      if (h.get("if-none-match") === this.etag) return new Response(null, { status: 304 });
      return new Response(this.configBody ?? signSnapshot(this.snapshotFor(this.configVersion)), {
        headers: { etag: this.etag },
      });
    }
    if (url.pathname.startsWith("/v1/")) {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      const body = String(init?.body ?? "");
      this.front.push({
        path: url.pathname + url.search,
        body,
        auth: verifyConnectorRequest(
          {
            method: init?.method ?? "GET",
            pathWithQuery: url.pathname + url.search,
            body,
            headers,
          },
          new Map([["tz-web", integrationKeys]]),
        ),
      });
      if (url.pathname.endsWith("/consume")) {
        if (this.consume === "down") return new Response(null, { status: 503 });
        return new Response(null, { status: this.consume === "ok" ? 204 : 409 });
      }
      if (url.pathname.endsWith("/try-pass")) return this.tryPass();
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

export const baseEnv = (over: Partial<FlowGateEnv> = {}): FlowGateEnv => ({
  FLOWGATE_INTEGRATION_ID: "tz-web",
  FLOWGATE_FRONT_API_URL: FRONT,
  FLOWGATE_CONFIG_READ_KEY: "read-key",
  FLOWGATE_INTEGRATION_KEYS: JSON.stringify(integrationKeys),
  FLOWGATE_PEPPER: PEPPER,
  ...over,
});

export const ctxStub = () => {
  const pending: Array<Promise<unknown>> = [];
  return {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    settle: async () => {
      await Promise.all(pending.splice(0));
    },
  };
};
