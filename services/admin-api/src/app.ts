import "reflect-metadata";
import multipart from "@fastify/multipart";
import { makePool, migrate, runWithAuditContext, upsertTenant } from "@flowgate/db";
import { HEADERS, LAYOUT_LIMITS } from "@flowgate/protocol";
import { RedisPool } from "@flowgate/redis-pool";
import { registerScripts } from "@flowgate/redis-scripts";
import { Inject, Module, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Pool } from "pg";
import { type Logger, pino } from "pino";
import { AssetsController } from "./assets/assets.controller.ts";
import { AssetsService } from "./assets/assets.service.ts";
import { AuthGuard } from "./auth/auth.guard.ts";
import type { AdminConfig } from "./config.ts";
import { ProblemFilter } from "./errors.ts";
import { IntegrationsController } from "./integrations/integrations.controller.ts";
import { IntegrationsService } from "./integrations/integrations.service.ts";
import { InvitesController } from "./invites/invites.controller.ts";
import { InvitesService } from "./invites/invites.service.ts";
import { LayoutsController } from "./layouts/layouts.controller.ts";
import { LayoutsService } from "./layouts/layouts.service.ts";
import { MiscController } from "./misc.controller.ts";
import { RedisRouter } from "./redis/redis-router.ts";
import { ReportsController } from "./reports/reports.controller.ts";
import { ReportsService } from "./reports/reports.service.ts";
import { RoomPublisher } from "./rooms/publisher.ts";
import { RoomsController } from "./rooms/rooms.controller.ts";
import { RoomsService } from "./rooms/rooms.service.ts";
import { RulesController } from "./rules/rules.controller.ts";
import { RulesService } from "./rules/rules.service.ts";
import { ObjectStore } from "./storage.ts";
import { CONFIG, LOGGER, POOL, REDIS_POOL } from "./tokens.ts";
import { VisitorsController } from "./visitors/visitors.controller.ts";
import { VisitorsService } from "./visitors/visitors.service.ts";

@Module({})
class Lifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(REDIS_POOL) private readonly redis: RedisPool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(ObjectStore) private readonly store: ObjectStore,
    @Inject(LayoutsService) private readonly layouts: LayoutsService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await migrate(this.pool);
    await upsertTenant(this.pool, this.cfg.tenantId, this.cfg.tenantId);
    try {
      await this.store.ensureBucket();
      await this.layouts.seedPresetThumbnails();
    } catch (err) {
      this.log.warn({ err }, "object storage not ready; asset features will fail until it is");
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.quit();
    await this.pool.end().catch(() => undefined);
  }
}

export function buildModule(cfg: AdminConfig, log: Logger) {
  @Module({
    controllers: [
      RoomsController,
      LayoutsController,
      AssetsController,
      MiscController,
      VisitorsController,
      IntegrationsController,
      RulesController,
      InvitesController,
      ReportsController,
    ],
    providers: [
      { provide: CONFIG, useValue: cfg },
      { provide: LOGGER, useValue: log },
      { provide: POOL, useFactory: () => makePool(cfg.databaseUrl, 8) },
      {
        provide: REDIS_POOL,
        useFactory: () =>
          new RedisPool(cfg.redisInstances, {
            onConnect: (r, name) => {
              r.on("error", (err) => log.warn({ err, instance: name }, "redis error"));
              registerScripts(r);
            },
          }),
      },
      RedisRouter,
      VisitorsService,
      IntegrationsService,
      RulesService,
      InvitesService,
      ReportsService,
      ObjectStore,
      RoomPublisher,
      RoomsService,
      LayoutsService,
      AssetsService,
      Lifecycle,
      { provide: APP_GUARD, useClass: AuthGuard },
      {
        provide: APP_FILTER,
        useValue: new ProblemFilter((err) => log.error({ err }, "unhandled")),
      },
    ],
  })
  class AdminModule {}
  return AdminModule;
}

export async function buildApp(
  cfg: AdminConfig,
  log: Logger = pino({ name: "admin-api", level: process.env.LOG_LEVEL ?? "info" }),
): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    buildModule(cfg, log),
    new FastifyAdapter({ trustProxy: cfg.trustProxy }),
    { logger: false },
  );
  // Every audit row carries the client IP (behind the trusted proxy) and the tenant (#52).
  app
    .getHttpAdapter()
    .getInstance()
    .addHook("onRequest", (req, _reply, done) => {
      runWithAuditContext({ ip: req.ip, tenantId: cfg.tenantId }, done);
    });
  await app.register(multipart as never, {
    limits: { fileSize: LAYOUT_LIMITS.backgroundBytes, files: 1, fields: 5 },
  });
  app.enableCors({
    origin: cfg.corsOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type", "if-match"],
    exposedHeaders: ["etag", HEADERS.republish],
  });
  app.enableShutdownHooks();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
