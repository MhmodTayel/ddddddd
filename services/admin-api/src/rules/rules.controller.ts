import type { RepublishResult } from "@flowgate/protocol";
import {
  Body,
  Controller,
  Delete,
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
import { RulesService } from "./rules.service.ts";

/** Header carrying the `RepublishResult` JSON (keeps the response bodies unchanged). */
export const REPUBLISH_HEADER = "x-flowgate-republish";
const withHeader = <T>(reply: FastifyReply, r: { value: T; republish: RepublishResult }): T => {
  reply.header(REPUBLISH_HEADER, JSON.stringify(r.republish));
  return r.value;
};

@Controller("admin/v1")
export class RulesController {
  constructor(@Inject(RulesService) private readonly rules: RulesService) {}

  @Get("access-rules")
  @Perm("rules.read")
  list(@Query() q: { roomId?: string }) {
    return this.rules.list(q.roomId);
  }

  @Post("access-rules")
  @Perm("rules.write")
  async create(
    @Body() body: unknown,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withHeader(reply, await this.rules.create(body, req.user.id));
  }

  @Put("access-rules/:id")
  @Perm("rules.write")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return withHeader(reply, await this.rules.update(id, body, req.user.id));
  }

  @Delete("access-rules/:id")
  @HttpCode(204)
  @Perm("rules.write")
  async remove(
    @Param("id") id: string,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    reply.header(REPUBLISH_HEADER, JSON.stringify(await this.rules.remove(id, req.user.id)));
  }

  @Get("rooms/:id/abuse")
  @Perm("rules.read")
  abuse(@Param("id") id: string, @Query() q: { from?: string; to?: string }) {
    return this.rules.abuse(id, q.from, q.to);
  }
}
