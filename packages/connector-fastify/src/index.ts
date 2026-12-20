import type { KeyObject } from "node:crypto";
import {
  ConfigProvider,
  type ConnectorContext,
  type ConnectorEvent,
  type ConnectorRequest,
  decide,
  FetchFrontApi,
  type FrontApiPort,
  isNavigationRequest,
  JwksProvider,
  parseCookieHeader,
} from "@flowgate/connector-core";
import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import type { ConnectorSecret, Ed25519Jwk } from "@flowgate/protocol/node";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface FlowGateConnectorOptions {
  integrationId: string;
  /** Full URL of `GET /v1/integrations/{iid}/config`. */
  configUrl: string;
  /** Bearer read key for the config endpoint. */
  readKey: string;
  jwksUrl: string;
  /** Keyring: the `active` entry signs session cookies and Front API requests. */
  integrationKeys: ConnectorSecret[];
  pepper: Uint8Array | string;
  /** Unsigned snapshot baked into the build; used until the first successful config fetch. */
  bootstrapConfig: IntegrationConfigSnapshot;
  /** Resolve the logged-in user (needed for rooms with `identityRequired`). */
  getUserId?: (req: FastifyRequest) => string | undefined | Promise<string | undefined>;
  frontApiBaseUrl: string;
  /** Pinned fallback admission keys (public JWKs), trusted even when the JWKS URL is down. */
  pinnedJwks?: Array<Pick<Ed25519Jwk, "kid" | "x">>;
  /** Poll config / JWKS in the background (default true). Disable in tests. */
  poll?: boolean;
  frontApiTimeoutMs?: number; // default 800
  fetch?: typeof fetch;
  onEvent?: (e: ConnectorEvent) => void;
}

const SKIP_OVERRIDE = Symbol.for("skip-override");

function toConnectorRequest(req: FastifyRequest, userId: string | undefined): ConnectorRequest {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return {
    method: req.method,
    url: `${req.protocol}://${req.host}${req.raw.url ?? "/"}`,
    headers,
    cookies: parseCookieHeader(headers.cookie),
    ...(userId ? { userId } : {}),
    isNavigation: isNavigationRequest(req.method, headers),
  };
}

function applyHeaders(
  reply: FastifyReply,
  headers: Record<string, string>,
  setCookies: string[],
): void {
  for (const [k, v] of Object.entries(headers)) reply.header(k, v);
  if (setCookies.length) reply.header("set-cookie", setCookies);
}

async function flowgateConnector(app: FastifyInstance, o: FlowGateConnectorOptions): Promise<void> {
  const jwksProvider = new JwksProvider({
    url: o.jwksUrl,
    pinned: o.pinnedJwks ?? [],
    ...(o.fetch ? { fetch: o.fetch } : {}),
    onError: (e) => app.log.warn({ err: e }, "flowgate: jwks refresh failed"),
  });
  const configProvider = new ConfigProvider({
    iid: o.integrationId,
    configUrl: o.configUrl,
    readKey: o.readKey,
    keys: () => jwksProvider.keys(),
    bootstrap: o.bootstrapConfig,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    onError: (e) => app.log.warn({ error: e }, "flowgate: config refresh failed"),
    onSkippedRules: (s) => app.log.warn({ skipped: s }, "flowgate: rules skipped"),
  });
  const frontApi: FrontApiPort = new FetchFrontApi({
    baseUrl: o.frontApiBaseUrl,
    iid: o.integrationId,
    keys: () => o.integrationKeys,
    ...(o.frontApiTimeoutMs ? { timeoutMs: o.frontApiTimeoutMs } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });

  app.addHook("onReady", async () => {
    await jwksProvider.refresh();
    await configProvider.refresh();
    if (o.poll !== false) {
      jwksProvider.start();
      configProvider.start();
    }
  });
  app.addHook("onClose", async () => {
    jwksProvider.stop();
    configProvider.stop();
  });

  app.addHook("onRequest", async (req, reply) => {
    try {
      const { snapshot, compiled } = configProvider.current();
      const admissionKeys: Map<string, KeyObject> = jwksProvider.keys();
      const ctx: ConnectorContext = {
        snapshot,
        compiled,
        admissionKeys,
        integrationKeys: o.integrationKeys,
        pepper: o.pepper,
        nowSec: Math.floor(Date.now() / 1000),
        frontApi,
        onEvent: (e) => {
          req.log.info({ flowgate: e }, "flowgate event");
          o.onEvent?.(e);
        },
      };
      const userId = o.getUserId ? await o.getUserId(req) : undefined;
      const d = await decide(toConnectorRequest(req, userId), ctx);
      switch (d.type) {
        case "ignore":
          return;
        case "pass":
        case "cancel":
          applyHeaders(reply, d.responseHeaders, d.setCookies);
          return;
        case "redirect":
          applyHeaders(reply, { ...d.responseHeaders, "cache-control": "no-store" }, d.setCookies);
          return reply.code(d.status).header("location", d.location).send();
        case "ajax-queue":
          applyHeaders(reply, { ...d.responseHeaders, "cache-control": "no-store" }, []);
          return reply.code(d.status).send();
        case "native-queue":
          applyHeaders(reply, { ...d.responseHeaders, "cache-control": "no-store" }, []);
          return reply.code(d.status).type("application/json").send(d.body);
      }
    } catch (err) {
      // Active rooms fail closed: an internal error must never admit the visitor.
      req.log.error({ err }, "flowgate: connector error, failing closed");
      return reply
        .code(503)
        .header("cache-control", "no-store")
        .header("retry-after", "5")
        .send({ code: "CONNECTOR_ERROR" });
    }
  });
}

(flowgateConnector as unknown as Record<symbol, boolean>)[SKIP_OVERRIDE] = true;
export const flowgate: (app: FastifyInstance, o: FlowGateConnectorOptions) => Promise<void> =
  flowgateConnector;
export default flowgate;
