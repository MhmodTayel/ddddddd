import { HEADERS, type PublishLayoutResponse, type RepublishResult } from "@flowgate/protocol";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { LayoutsService } from "./layouts.service.ts";

const withHeader = (
  reply: FastifyReply,
  r: { value: PublishLayoutResponse; republish: RepublishResult },
): PublishLayoutResponse => {
  reply.header(HEADERS.republish, JSON.stringify(r.republish));
  return r.value;
};

@Controller("admin/v1")
export class LayoutsController {
  constructor(@Inject(LayoutsService) private readonly layouts: LayoutsService) {}

  @Get("layout-presets")
  @Perm("layouts.read")
  presets() {
    return this.layouts.presets();
  }

  @Get("layouts")
  @Perm("layouts.read")
  list(@Query("cursor") cursor?: string) {
    return this.layouts.list(cursor);
  }

  @Post("layouts")
  @Perm("layouts.write")
  create(@Body() body: unknown, @Req() req: AuthedRequest) {
    return this.layouts.create(body, req.user.id);
  }

  @Get("layouts/:id")
  @Perm("layouts.read")
  get(@Param("id") id: string) {
    return this.layouts.get(id);
  }

  @Put("layouts/:id/draft")
  @Perm("layouts.write")
  putDraft(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.layouts.putDraft(id, body, req.user.id);
  }

  @Post("layouts/:id/validate")
  @HttpCode(200)
  @Perm("layouts.read")
  validate(@Param("id") id: string, @Body() body: unknown) {
    return this.layouts.validate(id, body);
  }

  @Post("layouts/:id/approve")
  @HttpCode(200)
  @Perm("layouts.approve")
  approve(@Param("id") id: string, @Req() req: AuthedRequest) {
    return this.layouts.approve(id, req.user.id);
  }

  @Post("layouts/:id/publish")
  @HttpCode(200)
  @Perm("layouts.publish")
  async publish(
    @Param("id") id: string,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withHeader(reply, await this.layouts.publish(id, req.user.id));
  }

  @Get("layouts/:id/versions")
  @Perm("layouts.read")
  versions(@Param("id") id: string) {
    return this.layouts.versions(id);
  }

  @Post("layouts/:id/rollback/:version")
  @HttpCode(200)
  @Perm("layouts.publish")
  async rollback(
    @Param("id") id: string,
    @Param("version") version: string,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withHeader(reply, await this.layouts.rollback(id, version, req.user.id));
  }
}
