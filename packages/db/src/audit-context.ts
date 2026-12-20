import { AsyncLocalStorage } from "node:async_hooks";

/** Request-scoped context stamped on every audit row (review #52). */
export interface AuditContext {
  /** Client IP as seen behind the trusted proxy. */
  ip?: string | null;
  tenantId?: string | null;
}

const als = new AsyncLocalStorage<AuditContext>();

/** Runs `fn` with `ctx` as the ambient audit context (a Fastify hook passes its `done` here). */
export function runWithAuditContext<T>(ctx: AuditContext, fn: () => T): T {
  return als.run(ctx, fn);
}

export const currentAuditContext = (): AuditContext | undefined => als.getStore();
