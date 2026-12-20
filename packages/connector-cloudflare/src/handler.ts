import {
  type ConnectorOptions,
  type ConnectorRequest,
  consoleLogger,
  FAIL_CLOSED,
  FlowGateConnector,
  type FlowGateVisitor,
  isNavigationRequest,
  type Outcome,
  parseCookieHeader,
  webCrypto,
} from "@flowgate/connector-core";
import {
  type CacheLike,
  type ExecutionContextLike,
  type FlowGateEnv,
  isShadow,
  type ParsedEnv,
  parseEnv,
} from "./env.ts";
import { withLastKnownGood } from "./lkg-fetch.ts";

export type { ConnectorMode, DecisionCounter, DecisionRecord } from "@flowgate/connector-core";

export interface FlowGateWorkerOptions {
  /**
   * Resolve the logged-in user (rooms with `identityRequired`; also the wave-7 identity hand-off).
   * Runs inside the guarded section: a throw fails closed (enforce) or continues (shadow).
   * Without it such rooms never admit.
   */
  getUserId?: (
    request: Request,
    env: FlowGateEnv,
  ) => string | undefined | Promise<string | undefined>;
  /** Origin fetch (default: global `fetch`, i.e. the zone's origin for a route-bound Worker). */
  originFetch?: (request: Request) => Promise<Response>;
  /** Fetch for Front API / config / JWKS calls (default: global `fetch`). Tests inject a fake. */
  fetch?: typeof fetch;
  /** Cache API (default: `globalThis.caches?.default`). `null` disables it. */
  cache?: CacheLike | null;
  /** Clock for refresh scheduling (default `Date.now`). */
  now?: () => number;
  onEvent?: ConnectorOptions["onEvent"];
  onDecision?: ConnectorOptions["onDecision"];
  logger?: ConnectorOptions["logger"];
}

/** Per-isolate state: one connector per distinct set of bindings. */
interface State {
  key: string;
  parsed: ParsedEnv;
  connector: FlowGateConnector;
  lastConfigAt: number;
  lastJwksAt: number;
  /** A signed config (or a bootstrap config) is in force. */
  loaded: boolean;
  inflight: Promise<void> | undefined;
}

const ENV_FIELDS = [
  "FLOWGATE_INTEGRATION_ID",
  "FLOWGATE_FRONT_API_URL",
  "FLOWGATE_CONFIG_READ_KEY",
  "FLOWGATE_INTEGRATION_KEYS",
  "FLOWGATE_PEPPER",
  "FLOWGATE_JWKS_URL",
  "FLOWGATE_CONFIG_URL",
  "FLOWGATE_PINNED_JWKS",
  "FLOWGATE_BOOTSTRAP_CONFIG",
  "FLOWGATE_CONNECTOR_MODE",
  "FLOWGATE_CONFIG_REFRESH_SEC",
  "FLOWGATE_JWKS_REFRESH_SEC",
  "FLOWGATE_FRONT_API_TIMEOUT_MS",
] as const;

const jsonResponse = (status: number, headers: Record<string, string>, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
  });

/** Translate a connector {@link Outcome} that responds on its own into a `Response`. */
export function toResponse(o: Extract<Outcome, { kind: "respond" }>): Response {
  const res = jsonResponse(o.status, o.headers, o.body);
  for (const c of o.setCookies) res.headers.append("set-cookie", c);
  return res;
}

/** Add the outcome's response headers and cookies to the origin's answer. */
export function decorate(origin: Response, o: Extract<Outcome, { kind: "continue" }>): Response {
  if (!Object.keys(o.headers).length && !o.setCookies.length) return origin;
  // Responses from fetch() have immutable headers: rebuild (the body stream is passed through).
  const res = new Response(origin.body, origin);
  for (const [k, v] of Object.entries(o.headers)) res.headers.set(k, v);
  for (const c of o.setCookies) res.headers.append("set-cookie", c);
  return res;
}

/** Request headers the Worker sets on the origin request (and strips from the client's). */
export const VISITOR_HEADER_PREFIX = "x-flowgate-visitor-";
export const VISITOR_HEADERS = {
  rid: `${VISITOR_HEADER_PREFIX}rid`,
  qid: `${VISITOR_HEADER_PREFIX}qid`,
  reason: `${VISITOR_HEADER_PREFIX}reason`,
} as const;

/**
 * The request to send to the origin: every client-supplied `x-flowgate-visitor-*` header is
 * removed (spoofing), then the connector's visitor, if any, is added. `qid` only when present.
 */
export function forwardRequest(request: Request, visitor?: FlowGateVisitor): Request {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith(VISITOR_HEADER_PREFIX)) headers.delete(name);
  }
  if (visitor) {
    headers.set(VISITOR_HEADERS.rid, visitor.rid);
    if (visitor.qid) headers.set(VISITOR_HEADERS.qid, visitor.qid);
    headers.set(VISITOR_HEADERS.reason, visitor.reason);
  }
  return new Request(request, { headers });
}

export function toConnectorRequest(request: Request, userId: string | undefined): ConnectorRequest {
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  // CF-Connecting-IP is set by Cloudflare's edge (a client-sent value is overwritten).
  const ip = headers["cf-connecting-ip"];
  return {
    method: request.method,
    url: request.url,
    headers,
    cookies: parseCookieHeader(headers.cookie),
    ...(userId ? { userId } : {}),
    ...(ip ? { ip } : {}),
    isNavigation: isNavigationRequest(request.method, headers),
  };
}

/**
 * Build the Worker module. `export default createFlowGateWorker()` is the whole deployment;
 * pass `getUserId` for identity-bound rooms.
 */
export function createFlowGateWorker(opts: FlowGateWorkerOptions = {}): {
  fetch(request: Request, env: FlowGateEnv, ctx: ExecutionContextLike): Promise<Response>;
  /** Decision counters of the isolate's current connector (for tests / debugging). */
  counters(): ReturnType<FlowGateConnector["counters"]>;
} {
  const now = opts.now ?? Date.now;
  const logger = opts.logger ?? consoleLogger;
  let state: State | undefined;

  const cacheOf = (): CacheLike | undefined => {
    if (opts.cache === null) return undefined;
    if (opts.cache) return opts.cache;
    return (globalThis as { caches?: { default?: CacheLike } }).caches?.default;
  };

  function stateFor(env: FlowGateEnv): State {
    const key = JSON.stringify(ENV_FIELDS.map((f) => env[f] ?? null));
    if (state?.key === key) return state;
    const parsed = parseEnv(env);
    const o = parsed.options;
    const baseFetch = opts.fetch ?? ((i, init) => fetch(i, init));
    const connector = new FlowGateConnector({
      ...o,
      crypto: webCrypto,
      logger,
      fetch: withLastKnownGood(
        baseFetch as typeof fetch,
        { [o.configUrl]: `config:${o.integrationId}`, [o.jwksUrl]: `jwks:${o.integrationId}` },
        { cache: cacheOf(), kv: parsed.kv },
      ),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      ...(opts.onDecision ? { onDecision: opts.onDecision } : {}),
    });
    state = {
      key,
      parsed,
      connector,
      lastConfigAt: 0,
      lastJwksAt: 0,
      loaded: parsed.hasBootstrap,
      inflight: undefined,
    };
    return state;
  }

  /** One refresh at a time per isolate; JWKS first (the snapshot signature needs its keys). */
  function refresh(s: State): Promise<void> {
    if (s.inflight) return s.inflight;
    const t = now();
    const doJwks = s.lastJwksAt === 0 || t - s.lastJwksAt >= s.parsed.jwksRefreshMs;
    s.inflight = (async () => {
      if (doJwks) {
        await s.connector.refreshJwks();
        s.lastJwksAt = t;
      }
      const r = await s.connector.refreshConfig();
      s.lastConfigAt = t;
      if (r.status !== "error") s.loaded = true;
    })().finally(() => {
      s.inflight = undefined;
    });
    return s.inflight;
  }

  /** Cold isolate (or still no config): wait for the first fetch. Afterwards refresh in the background on TTL. */
  async function ensureFresh(s: State, ctx: ExecutionContextLike): Promise<void> {
    if (!s.loaded) {
      // Retry at most once per second while the control plane is unreachable.
      if (s.lastConfigAt === 0 || now() - s.lastConfigAt >= 1000) await refresh(s);
      else await s.inflight;
      return;
    }
    if (s.lastConfigAt === 0) {
      await refresh(s); // bootstrap configured: still do the first fetch before deciding
      return;
    }
    if (now() - s.lastConfigAt >= s.parsed.configRefreshMs) ctx.waitUntil(refresh(s));
  }

  const failClosed = (): Response =>
    toResponse(FAIL_CLOSED as Extract<Outcome, { kind: "respond" }>);

  async function handle(
    request: Request,
    env: FlowGateEnv,
    ctx: ExecutionContextLike,
  ): Promise<Response> {
    const origin = opts.originFetch ?? ((r: Request) => fetch(r));
    let s: State;
    try {
      s = stateFor(env);
    } catch (err) {
      // Misconfigured bindings: enforce fails closed; an explicit shadow Worker keeps serving.
      logger.error({ err: String(err) }, "flowgate: invalid Worker configuration");
      return isShadow(env) ? origin(forwardRequest(request)) : failClosed();
    }
    await ensureFresh(s, ctx);
    if (!s.loaded && s.parsed.mode === "enforce") {
      logger.error({}, "flowgate: no signed config yet and no bootstrap config, failing closed");
      return failClosed();
    }
    const outcome = await s.connector.handle(async () =>
      toConnectorRequest(request, opts.getUserId ? await opts.getUserId(request, env) : undefined),
    );
    if (outcome.kind === "respond") return toResponse(outcome);
    let res: Response;
    try {
      res = await origin(forwardRequest(request, outcome.visitor));
    } catch (err) {
      logger.error({ err: String(err) }, "flowgate: origin fetch failed");
      return jsonResponse(502, { "cache-control": "no-store" }, { code: "ORIGIN_UNREACHABLE" });
    }
    return decorate(res, outcome);
  }

  return {
    fetch: handle,
    counters: () => state?.connector.counters() ?? [],
  };
}
