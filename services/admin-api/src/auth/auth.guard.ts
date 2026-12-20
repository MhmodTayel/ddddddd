import { type AdminPermission, type AdminUser, can } from "@flowgate/protocol";
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import type { AdminConfig } from "../config.ts";
import { AdminError } from "../errors.ts";
import { CONFIG } from "../tokens.ts";
import { OidcVerifier } from "./oidc.ts";

const PERM_KEY = "flowgate:permission";
/** A permission, `"any"` (authenticated, no role needed) or `"public"` (no auth). */
export type Access = AdminPermission | "any" | "public";
export const Perm = (p: Access) => SetMetadata(PERM_KEY, p);

export type AuthedRequest = FastifyRequest & { user: AdminUser };

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly oidc: OidcVerifier | null;

  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
  ) {
    this.oidc = cfg.authMode === "oidc" ? new OidcVerifier(cfg.oidc) : null;
  }

  private async authenticate(header: string | undefined): Promise<AdminUser | null> {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    if (!m) return null;
    const token = m[1] as string;
    if (this.cfg.authMode === "dev") return this.cfg.devTokens[token] ?? null;
    return this.oidc ? this.oidc.verifyToken(token) : null;
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const access = this.reflector.getAllAndOverride<Access | undefined>(PERM_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (access === "public") return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    // Routes without a declared permission are denied: fail closed.
    if (access === undefined) throw new AdminError("FORBIDDEN", "No permission declared");
    const user = await this.authenticate(req.headers.authorization);
    if (!user) throw new AdminError("UNAUTHENTICATED");
    if (access !== "any" && !can(user, access)) throw new AdminError("FORBIDDEN");
    req.user = user;
    return true;
  }
}
