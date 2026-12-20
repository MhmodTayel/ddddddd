import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from "@nestjs/common";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { IntegrationsService } from "./integrations.service.ts";

@Controller("admin/v1/integrations")
export class IntegrationsController {
  constructor(@Inject(IntegrationsService) private readonly svc: IntegrationsService) {}

  @Get()
  @Perm("integrations.read")
  list() {
    return this.svc.list();
  }

  @Post()
  @Perm("integrations.write")
  create(@Body() body: unknown, @Req() req: AuthedRequest) {
    return this.svc.create(body, req.user.id);
  }

  @Get(":id")
  @Perm("integrations.read")
  get(@Param("id") id: string) {
    return this.svc.get(id);
  }

  @Patch(":id")
  @Perm("integrations.write")
  patch(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @Req() req: AuthedRequest,
  ) {
    return this.svc.patch(id, body, ifMatch, req.user.id);
  }

  @Post(":id/publish")
  @HttpCode(200)
  @Perm("integrations.publish")
  publish(@Param("id") id: string, @Req() req: AuthedRequest) {
    return this.svc.publish(id, req.user.id);
  }

  @Post(":id/read-key")
  @HttpCode(200)
  @Perm("integrations.write")
  rotate(@Param("id") id: string, @Req() req: AuthedRequest) {
    return this.svc.rotateReadKey(id, req.user.id);
  }

  @Get(":id/versions")
  @Perm("integrations.read")
  versions(@Param("id") id: string) {
    return this.svc.versions(id);
  }
}
