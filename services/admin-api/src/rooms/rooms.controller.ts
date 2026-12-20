import { can } from "@flowgate/protocol";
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
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { RoomsService } from "./rooms.service.ts";

@Controller("admin/v1/rooms")
export class RoomsController {
  constructor(@Inject(RoomsService) private readonly rooms: RoomsService) {}

  @Get()
  @Perm("rooms.read")
  list(@Query() q: { status?: string; q?: string; cursor?: string; missingCaptchaKey?: string }) {
    return this.rooms.list(q);
  }

  @Post()
  @Perm("rooms.write")
  create(@Body() body: unknown, @Req() req: AuthedRequest) {
    return this.rooms.create(body, req.user.id);
  }

  @Get(":id")
  @Perm("rooms.read")
  get(@Param("id") id: string) {
    return this.rooms.get(id);
  }

  @Patch(":id")
  @Perm("rooms.write")
  patch(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @Req() req: AuthedRequest,
  ) {
    return this.rooms.patch(id, body, ifMatch, req.user.id);
  }

  @Post(":id/publish")
  @HttpCode(200)
  @Perm("rooms.publish")
  publish(@Param("id") id: string, @Req() req: AuthedRequest) {
    return this.rooms.publish(id, req.user.id);
  }

  @Get(":id/versions")
  @Perm("rooms.read")
  versions(@Param("id") id: string) {
    return this.rooms.versions(id);
  }

  @Get(":id/live")
  @Perm("rooms.read")
  live(@Param("id") id: string) {
    return this.rooms.live(id);
  }

  @Post(":id/commands")
  @HttpCode(202)
  @Perm("rooms.operate")
  async command(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    await this.rooms.command(id, body, {
      id: req.user.id,
      canEnd: can(req.user, "rooms.end"),
    });
    return { accepted: true };
  }

  @Put(":id/outflow")
  @Perm("rooms.operate")
  outflow(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.rooms.setOutflow(id, body, req.user.id);
  }

  @Put(":id/broadcast")
  @Perm("rooms.operate")
  broadcast(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.rooms.setBroadcast(id, body, req.user.id);
  }

  @Get(":id/stats")
  @Perm("rooms.read")
  stats(@Param("id") id: string, @Query() q: { from?: string; to?: string }) {
    return this.rooms.stats(id, q.from, q.to);
  }
}
