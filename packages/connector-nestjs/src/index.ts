import "reflect-metadata";
import type { ServerResponse } from "node:http";
import {
  type ConnectorOptions,
  FlowGateConnector,
  type Outcome,
  type FlowGateVisitor as Visitor,
} from "@flowgate/connector-core";
import {
  createParamDecorator,
  type DynamicModule,
  type ExecutionContext,
  Inject,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type ModuleMetadata,
  type NestMiddleware,
  type NestModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleInit,
  RequestMethod,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { bodyOf, type RequestView, toConnectorRequest } from "./http.ts";

export type {
  ConnectorMode,
  DecisionCounter,
  DecisionRecord,
} from "@flowgate/connector-core";
export { FlowGateConnector } from "@flowgate/connector-core";

/** `request.flowgate`: set by the connector on requests it let through with a session. */
export type FlowGateVisitor = Visitor;

/**
 * Param decorator: the {@link FlowGateVisitor} of the current request (`rid`, real `qid` when
 * there is one, `reason`, `via`), or `undefined` when the request carries no FlowGate session
 * (no rule matched, disabled room, fail-open pass). Works on Express and Fastify.
 *
 * ```ts
 * @Post("orders/:id/complete")
 * complete(@FlowGateVisitor() visitor: FlowGateVisitor | undefined) { ... }
 * ```
 */
export const FlowGateVisitor = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): Visitor | undefined =>
    ctx.switchToHttp().getRequest<{ flowgate?: Visitor }>().flowgate,
);

export interface FlowGateModuleOptions extends ConnectorOptions {
  /**
   * Resolve the logged-in user (needed for rooms with `identityRequired`). Receives the
   * platform request: an Express `Request` or a `FastifyRequest`.
   */
  // biome-ignore lint/suspicious/noExplicitAny: the request type depends on the Nest platform (Express or Fastify) chosen by the host app
  getUserId?: (req: any) => string | undefined | Promise<string | undefined>;
}

export const FLOWGATE_OPTIONS = Symbol.for("flowgate.nest.options");
export const FLOWGATE_CONNECTOR = Symbol.for("flowgate.nest.connector");

export interface FlowGateModuleAsyncOptions extends Pick<ModuleMetadata, "imports"> {
  // biome-ignore lint/suspicious/noExplicitAny: Nest's own `inject` token list is untyped
  inject?: any[];
  useFactory: (...args: never[]) => FlowGateModuleOptions | Promise<FlowGateModuleOptions>;
}

/** Owns the connector's lifecycle: first config/JWKS fetch at bootstrap, polling stopped at shutdown. */
@Injectable()
class ConnectorLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(@Inject(FLOWGATE_CONNECTOR) private readonly connector: FlowGateConnector) {}
  onApplicationBootstrap(): Promise<void> {
    return this.connector.start();
  }
  onApplicationShutdown(): void {
    this.connector.stop();
  }
}

function applyRaw(res: ServerResponse, o: Outcome): void {
  for (const [k, v] of Object.entries(o.headers)) res.setHeader(k, v);
  if (o.setCookies.length) {
    const existing = res.getHeader("set-cookie");
    const prev =
      existing === undefined ? [] : ([] as string[]).concat(existing as string | string[]);
    res.setHeader("set-cookie", [...prev, ...o.setCookies]);
  }
}

/** Express platform: Nest middleware on every route. */
@Injectable()
export class FlowGateMiddleware implements NestMiddleware {
  constructor(
    @Inject(FLOWGATE_CONNECTOR) private readonly connector: FlowGateConnector,
    @Inject(FLOWGATE_OPTIONS) private readonly o: FlowGateModuleOptions,
  ) {}

  async use(
    // biome-ignore lint/suspicious/noExplicitAny: structural view of the Express request
    req: any,
    res: ServerResponse,
    next: (err?: unknown) => void,
  ): Promise<void> {
    const outcome = await this.connector.handle(async () =>
      toConnectorRequest(
        {
          method: req.method,
          headers: req.headers,
          protocol: req.protocol ?? (req.socket?.encrypted ? "https" : "http"),
          host: req.host ?? req.headers.host ?? "",
          url: req.originalUrl ?? req.url,
          ip: typeof req.ip === "string" ? req.ip : undefined,
        } satisfies RequestView,
        this.o.getUserId ? await this.o.getUserId(req) : undefined,
      ),
    );
    applyRaw(res, outcome);
    if (outcome.kind === "continue") {
      req.flowgate = outcome.visitor;
      return next();
    }
    res.statusCode = outcome.status;
    const body = bodyOf(outcome);
    if (body !== undefined) res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(body);
  }
}

/** Minimal structural view of a Fastify instance/request/reply (no hard dependency on fastify). */
interface FastifyLikeRequest extends RequestView {
  raw: { url?: string };
  flowgate?: Visitor | undefined;
}
interface FastifyLikeReply {
  header(k: string, v: string | string[]): unknown;
  code(n: number): unknown;
  type(t: string): unknown;
  send(body?: unknown): unknown;
}
interface FastifyLike {
  addHook(
    name: "onRequest",
    fn: (req: FastifyLikeRequest, reply: FastifyLikeReply) => Promise<unknown>,
  ): unknown;
}

function installFastifyHook(
  app: FastifyLike,
  connector: FlowGateConnector,
  o: FlowGateModuleOptions,
): void {
  app.addHook("onRequest", async (req, reply) => {
    const outcome = await connector.handle(async () =>
      toConnectorRequest(
        {
          method: req.method,
          headers: req.headers,
          protocol: req.protocol,
          host: req.host,
          url: req.raw.url ?? "/",
          ip: req.ip,
        },
        o.getUserId ? await o.getUserId(req) : undefined,
      ),
    );
    for (const [k, v] of Object.entries(outcome.headers)) reply.header(k, v);
    if (outcome.setCookies.length) reply.header("set-cookie", outcome.setCookies);
    if (outcome.kind === "continue") {
      req.flowgate = outcome.visitor;
      return;
    }
    reply.code(outcome.status);
    if (outcome.body !== undefined) reply.type("application/json");
    return reply.send(outcome.body);
  });
}

/**
 * NestJS module for the FlowGate connector. Works on `@nestjs/platform-express` (Nest
 * middleware) and `@nestjs/platform-fastify` (Fastify `onRequest` hook), both delegating to the
 * same {@link FlowGateConnector} from `@flowgate/connector-core`.
 *
 * The module is global: inject `FLOWGATE_CONNECTOR` anywhere to read `counters()`.
 */
@Module({})
export class FlowGateModule implements NestModule, OnModuleInit {
  constructor(
    @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
    @Inject(FLOWGATE_CONNECTOR) private readonly connector: FlowGateConnector,
    @Inject(FLOWGATE_OPTIONS) private readonly o: FlowGateModuleOptions,
  ) {}

  static forRoot(options: FlowGateModuleOptions): DynamicModule {
    return FlowGateModule.build([], {
      provide: FLOWGATE_OPTIONS,
      useValue: options,
    });
  }

  static forRootAsync(a: FlowGateModuleAsyncOptions): DynamicModule {
    return FlowGateModule.build(a.imports ?? [], {
      provide: FLOWGATE_OPTIONS,
      useFactory: a.useFactory,
      inject: a.inject ?? [],
    });
  }

  private static build(
    imports: NonNullable<ModuleMetadata["imports"]>,
    options: NonNullable<ModuleMetadata["providers"]>[number],
  ): DynamicModule {
    return {
      module: FlowGateModule,
      global: true,
      imports,
      providers: [
        options,
        {
          provide: FLOWGATE_CONNECTOR,
          useFactory: (o: FlowGateModuleOptions) => new FlowGateConnector(o),
          inject: [FLOWGATE_OPTIONS],
        },
        ConnectorLifecycle,
        FlowGateMiddleware,
      ],
      exports: [FLOWGATE_OPTIONS, FLOWGATE_CONNECTOR],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    if (this.host.httpAdapter?.getType() === "fastify") return; // handled by `onModuleInit`
    consumer.apply(FlowGateMiddleware).forRoutes({ path: "{*path}", method: RequestMethod.ALL });
  }

  onModuleInit(): void {
    const adapter = this.host.httpAdapter;
    if (adapter?.getType() !== "fastify") return;
    installFastifyHook(adapter.getInstance() as FastifyLike, this.connector, this.o);
  }
}
