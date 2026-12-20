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
} from "@nestjs/common";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { RulesService } from "./rules.service.ts";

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
  create(@Body() body: unknown, @Req() req: AuthedRequest) {
    return this.rules.create(body, req.user.id);
  }

  @Put("access-rules/:id")
  @Perm("rules.write")
  update(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.rules.update(id, body, req.user.id);
  }

  @Delete("access-rules/:id")
  @HttpCode(204)
  @Perm("rules.write")
  async remove(@Param("id") id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.rules.remove(id, req.user.id);
  }

  @Get("rooms/:id/abuse")
  @Perm("rules.read")
  abuse(@Param("id") id: string, @Query() q: { from?: string; to?: string }) {
    return this.rules.abuse(id, q.from, q.to);
  }
}
