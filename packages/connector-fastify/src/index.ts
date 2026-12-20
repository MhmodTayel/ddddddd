import {
  type ConnectorOptions,
  type ConnectorRequest,
  FlowGateConnector,
  type FlowGateVisitor,
  isNavigationRequest,
  type Outcome,
  parseCookieHeader,
} from "@flowgate/connector-core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export type {
  ConnectorMode,
  DecisionCounter,
  DecisionRecord,
  FlowGateVisitor,
} from "@flowgate/connector-core";

export interface FlowGateConnectorOptions extends ConnectorOptions {
  /** Resolve the logged-in user (needed for rooms with `identityRequired`). */
  getUserId?: (req: FastifyRequest) => string | undefined | Promise<string | undefined>;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Present after registering the plugin: counters etc. */
    flowgate: FlowGateConnector;
  }
  interface FastifyRequest {
    /**
     * Who the connector let through (`rid`, real `qid` when there is one, `reason`, `via`).
     * `undefined` for requests no rule matched, disabled rooms and fail-open passes without a session.
     */
    flowgate: FlowGateVisitor | undefined;
  }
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
    ...(req.ip ? { ip: req.ip } : {}),
    isNavigation: isNavigationRequest(req.method, headers),
  };
}

function apply(reply: FastifyReply, o: Outcome): FastifyReply {
  for (const [k, v] of Object.entries(o.headers)) reply.header(k, v);
  if (o.setCookies.length) reply.header("set-cookie", o.setCookies);
  if (o.kind === "continue") return reply;
  reply.code(o.status);
  if (o.body !== undefined) reply.type("application/json");
  return reply;
}

async function flowgateConnector(app: FastifyInstance, o: FlowGateConnectorOptions): Promise<void> {
  const connector = new FlowGateConnector({
    logger: app.log as unknown as NonNullable<ConnectorOptions["logger"]>,
    ...o,
  });
  app.decorate("flowgate", connector);
  app.decorateRequest("flowgate", undefined);

  app.addHook("onReady", () => connector.start());
  app.addHook("onClose", async () => connector.stop());

  app.addHook("onRequest", async (req, reply) => {
    const outcome = await connector.handle(async () =>
      toConnectorRequest(req, o.getUserId ? await o.getUserId(req) : undefined),
    );
    apply(reply, outcome);
    if (outcome.kind === "continue") req.flowgate = outcome.visitor;
    if (outcome.kind === "respond") return reply.send(outcome.body);
  });
}

(flowgateConnector as unknown as Record<symbol, boolean>)[SKIP_OVERRIDE] = true;
export const flowgate: (app: FastifyInstance, o: FlowGateConnectorOptions) => Promise<void> =
  flowgateConnector;
export default flowgate;
