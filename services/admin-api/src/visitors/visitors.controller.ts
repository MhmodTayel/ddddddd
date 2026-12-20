import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { VisitorsService } from "./visitors.service.ts";

@Controller("admin/v1/rooms/:id/visitors/:qid")
export class VisitorsController {
  constructor(@Inject(VisitorsService) private readonly visitors: VisitorsService) {}

  @Get()
  @Perm("visitors.read")
  get(@Param("id") id: string, @Param("qid") qid: string, @Req() req: AuthedRequest) {
    return this.visitors.lookup(id, qid, req.user.id);
  }

  @Post("cancel")
  @HttpCode(200)
  @Perm("visitors.cancel")
  cancel(
    @Param("id") id: string,
    @Param("qid") qid: string,
    @Body() body: unknown,
    @Req() req: AuthedRequest,
  ) {
    return this.visitors.cancel(id, qid, body, req.user.id);
  }
}
