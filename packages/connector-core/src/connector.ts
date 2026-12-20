import type { IntegrationConfigSnapshot } from "@flowgate/protocol";
import type { ConnectorSecret, Ed25519Jwk } from "@flowgate/protocol/node";
import { ConfigProvider, type RefreshResult } from "./config-provider.ts";
import type { ConnectorCrypto } from "./crypto.ts";
import { decideDetailed } from "./decide.ts";
import { FetchFrontApi } from "./front-api.ts";
import { JwksProvider } from "./jwks-provider.ts";
import { CONTINUE, FAIL_CLOSED, type Outcome, outcomeFor } from "./respond.ts";
import {
  type ConnectorContext,
  type ConnectorEvent,
  type ConnectorRequest,
  createTryPassMemory,
  type Decision,
  type FrontApiPort,
  type TryPassMemory,
} from "./types.ts";

/**
 * `enforce`: apply decisions. `shadow`: compute the full decision, record it, never apply it
 * (no redirect, block, cancel, cookie or Front API mutation). Env var `FLOWGATE_CONNECTOR_MODE`.
 */
export type ConnectorMode = "enforce" | "shadow";
export const MODE_ENV = "FLOWGATE_CONNECTOR_MODE";

/** `undefined` / empty → `enforce`. Anything else than the two modes throws (misconfiguration). */
export function parseConnectorMode(value: string | undefined): ConnectorMode {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "" || v === "enforce") return "enforce";
  if (v === "shadow") return "shadow";
  throw new Error(`${MODE_ENV} must be "enforce" or "shadow", got "${value}"`);
}

/** Explicit option wins; otherwise the environment variable; otherwise `enforce`. */
export function resolveConnectorMode(
  option: ConnectorMode | undefined,
  // `process` does not exist in edge runtimes (Workers): they pass `mode` explicitly.
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
): ConnectorMode {
  return option ? parseConnectorMode(option) : parseConnectorMode(env[MODE_ENV]);
}

/** pino-compatible subset (`logger.info(obj, msg)`), also satisfied by Nest/Fastify loggers. */
export interface ConnectorLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/** Writes one JSON line per call to stdout/stderr. */
export const consoleLogger: ConnectorLogger = {
  info: (o, m) => console.log(JSON.stringify({ level: "info", msg: m, ...o })),
  warn: (o, m) => console.warn(JSON.stringify({ level: "warn", msg: m, ...o })),
  error: (o, m) => console.error(JSON.stringify({ level: "error", msg: m, ...o })),
};

/** One observed decision (also the label set of the per-decision counter). */
export interface DecisionRecord {
  mode: ConnectorMode;
  decision: Decision["type"];
  /** Absent when no rule matched. */
  rid?: string;
  reason: string;
  method: string;
  path: string;
}

export interface DecisionCounter extends Omit<DecisionRecord, "method" | "path"> {
  count: number;
}

export interface ConnectorOptions {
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
  frontApiBaseUrl: string;
  /** Pinned fallback admission keys (public JWKs), trusted even when the JWKS URL is down. */
  pinnedJwks?: Array<Pick<Ed25519Jwk, "kid" | "x">>;
  /** Poll config / JWKS in the background (default true). Disable in tests. */
  poll?: boolean;
  frontApiTimeoutMs?: number; // default 800
  /** Crypto primitives; default: `node:crypto` on Node, WebCrypto on edge runtimes. */
  crypto?: ConnectorCrypto;
  fetch?: typeof fetch;
  onEvent?: (e: ConnectorEvent) => void;
  /** `enforce` (default) or `shadow`; falls back to env `FLOWGATE_CONNECTOR_MODE`. */
  mode?: ConnectorMode;
  /**
   * Called once per request with the decision (both modes). Default: increments the in-memory
   * counter (see `counters()`) and, in shadow mode, logs one structured line.
   * A custom hook replaces the logging; the in-memory counter is always maintained.
   */
  onDecision?: (r: DecisionRecord) => void;
  /** Default: {@link consoleLogger}. */
  logger?: ConnectorLogger;
  /** Last try-pass answer per room (Review H1). Default: a fresh in-memory map; tests inject one. */
  tryPassMemory?: TryPassMemory;
}

/** Front API stand-in for shadow mode: never calls the network, assumes single-use consume is ok. */
const SHADOW_FRONT_API: FrontApiPort = {
  consume: async () => "ok",
  cancel: async () => true,
  tryPass: async () => ({ kind: "error", reason: "network" }), // never reached: decide() skips try-pass in shadow
};

/**
 * Framework-neutral connector: owns config/JWKS providers and the Front API client, turns a
 * request into an {@link Outcome}. Adapters (Fastify, NestJS) only translate to/from it.
 */
export class FlowGateConnector {
  readonly mode: ConnectorMode;
  private readonly jwks: JwksProvider;
  private readonly config: ConfigProvider;
  private readonly frontApi: FrontApiPort;
  private readonly log: ConnectorLogger;
  private readonly counts = new Map<string, DecisionCounter>();
  /** Last try-pass answer per room (Review H1), per connector instance. */
  private readonly tryPassMemory: TryPassMemory;

  constructor(private readonly o: ConnectorOptions) {
    this.mode = resolveConnectorMode(o.mode);
    this.log = o.logger ?? consoleLogger;
    this.tryPassMemory = o.tryPassMemory ?? createTryPassMemory();
    this.jwks = new JwksProvider({
      url: o.jwksUrl,
      pinned: o.pinnedJwks ?? [],
      ...(o.crypto ? { crypto: o.crypto } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      onError: (e) => this.log.warn({ err: e }, "flowgate: jwks refresh failed"),
      onLegacyKeys: (keys) => this.emit({ type: "jwks_legacy_keys", keys }),
    });
    this.config = new ConfigProvider({
      iid: o.integrationId,
      configUrl: o.configUrl,
      readKey: o.readKey,
      keys: () => this.jwks.keys("snapshot"),
      ...(o.crypto ? { crypto: o.crypto } : {}),
      bootstrap: o.bootstrapConfig,
      ...(o.fetch ? { fetch: o.fetch } : {}),
      onError: (e) => this.log.warn({ error: e }, "flowgate: config refresh failed"),
      onSkippedRules: (s) => this.log.warn({ skipped: s }, "flowgate: rules skipped"),
    });
    this.frontApi = new FetchFrontApi({
      baseUrl: o.frontApiBaseUrl,
      iid: o.integrationId,
      keys: () => o.integrationKeys,
      ...(o.crypto ? { crypto: o.crypto } : {}),
      ...(o.frontApiTimeoutMs ? { timeoutMs: o.frontApiTimeoutMs } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      // Consume 401/403 is reported by the decision engine; only cancel is reported here.
      onConfigError: (e) => {
        if (e.op === "cancel") this.emit({ type: "front_api_config_error", ...e });
      },
    });
  }

  /** Initial JWKS + config fetch, then background polling (unless `poll: false`). */
  async start(): Promise<void> {
    await this.refresh();
    if (this.o.poll !== false) {
      this.jwks.start();
      this.config.start();
    }
  }

  /**
   * One JWKS + config refresh (JWKS first: the snapshot signature needs the keys). Never throws.
   * Edge runtimes without timers call this on demand instead of {@link start}'s polling.
   */
  async refresh(): Promise<{ jwks: boolean; config: RefreshResult }> {
    const jwks = await this.refreshJwks();
    return { jwks, config: await this.refreshConfig() };
  }

  /** Refresh only the JWKS (never throws). True when the key set was replaced. */
  refreshJwks(): Promise<boolean> {
    return this.jwks.refresh();
  }

  /** Refresh only the signed integration config (never throws). */
  refreshConfig(): Promise<RefreshResult> {
    return this.config.refresh();
  }

  /** Version of the snapshot in use (the bootstrap's until the first successful refresh). */
  configVersion(): number {
    return this.config.current().snapshot.version;
  }

  stop(): void {
    this.jwks.stop();
    this.config.stop();
  }

  /** Snapshot of the per-decision counters (labels: mode, decision, rid, reason). */
  counters(): DecisionCounter[] {
    return [...this.counts.values()].map((c) => ({ ...c }));
  }

  private emit(e: ConnectorEvent): void {
    if (e.type === "front_api_config_error") {
      this.log.error(
        { flowgate: e },
        `flowgate: Front API answered ${e.status} to ${e.op} for room ${e.rid}: integration keys or room access are misconfigured`,
      );
    } else if (e.type === "jwks_legacy_keys") {
      this.log.warn(
        { flowgate: e },
        "flowgate: no JWKS key carries fg_use; accepting every key for every purpose (legacy). Re-pin keys with fg_use.",
      );
    } else {
      this.log.info({ flowgate: e }, "flowgate event");
    }
    this.o.onEvent?.(e);
  }

  private observe(r: DecisionRecord): void {
    const key = `${r.mode}|${r.decision}|${r.rid ?? ""}|${r.reason}`;
    const c = this.counts.get(key);
    if (c) c.count += 1;
    else
      this.counts.set(key, {
        mode: r.mode,
        decision: r.decision,
        reason: r.reason,
        ...(r.rid ? { rid: r.rid } : {}),
        count: 1,
      });
    if (this.o.onDecision) this.o.onDecision(r);
    else if (this.mode === "shadow" && r.reason !== "no_rule") {
      this.log.info({ flowgateDecision: r }, "flowgate shadow decision");
    }
  }

  /**
   * Decide and translate. `buildRequest` runs inside the guarded section so adapter-side
   * failures (e.g. the host's `getUserId`) are handled like any other internal error:
   * enforce → 503 (fail closed), shadow → request continues untouched.
   */
  async handle(buildRequest: () => ConnectorRequest | Promise<ConnectorRequest>): Promise<Outcome> {
    try {
      const req = await buildRequest();
      const { snapshot, compiled } = this.config.current();
      const shadow = this.mode === "shadow";
      const ctx: ConnectorContext = {
        snapshot,
        compiled,
        admissionKeys: this.jwks.keys("admission"),
        ...(this.o.crypto ? { crypto: this.o.crypto } : {}),
        integrationKeys: this.o.integrationKeys,
        pepper: this.o.pepper,
        nowSec: Math.floor(Date.now() / 1000),
        shadow,
        frontApi: shadow ? SHADOW_FRONT_API : this.frontApi,
        tryPassMemory: this.tryPassMemory,
        onEvent: (e) => this.emit(e),
      };
      const d = await decideDetailed(req, ctx);
      this.observe({
        mode: this.mode,
        decision: d.decision.type,
        ...(d.rid ? { rid: d.rid } : {}),
        reason: d.reason,
        method: req.method,
        path: safePath(req.url),
      });
      return shadow ? CONTINUE : outcomeFor(d.decision);
    } catch (err) {
      if (this.mode === "shadow") {
        this.log.error({ err }, "flowgate: connector error (shadow mode, request continues)");
        return CONTINUE;
      }
      this.log.error({ err }, "flowgate: connector error, failing closed");
      return FAIL_CLOSED;
    }
  }
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}
