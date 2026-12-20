import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { InvitesService } from "./invites.service.ts";

@Controller("admin/v1")
export class InvitesController {
  constructor(@Inject(InvitesService) private readonly invites: InvitesService) {}

  @Get("rooms/:id/invite-lists")
  @Perm("invites.read")
  list(@Param("id") id: string) {
    return this.invites.list(id);
  }

  @Post("rooms/:id/invite-lists")
  @Perm("invites.write")
  create(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.invites.createList(id, body, req.user.id);
  }

  @Post("invite-lists/:id/entries")
  @HttpCode(200)
  @Perm("invites.write")
  entries(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.invites.addEntries(id, body, req.user.id);
  }

  @Post("invite-lists/:id/tokens")
  @HttpCode(200)
  @Perm("invites.write")
  tokens(@Param("id") id: string, @Body() body: unknown, @Req() req: AuthedRequest) {
    return this.invites.issueTokens(id, body, req.user.id);
  }

  @Delete("invite-lists/:id")
  @HttpCode(204)
  @Perm("invites.write")
  async remove(@Param("id") id: string, @Req() req: AuthedRequest): Promise<void> {
    await this.invites.removeList(id, req.user.id);
  }
}
