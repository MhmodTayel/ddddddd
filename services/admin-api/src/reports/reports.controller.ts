import { Controller, Get, Inject, Param, Query, StreamableFile } from "@nestjs/common";
import { Perm } from "../auth/auth.guard.ts";
import { ReportsService } from "./reports.service.ts";

@Controller("admin/v1")
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  @Get("rooms/:id/report")
  @Perm("reports.read")
  report(@Param("id") id: string, @Query() q: { from?: string; to?: string }) {
    return this.reports.report(id, q.from, q.to);
  }

  @Get("rooms/:id/report.csv")
  @Perm("reports.read")
  async csv(@Param("id") id: string, @Query() q: { from?: string; to?: string }) {
    const { stream, filename } = await this.reports.csv(id, q.from, q.to);
    return new StreamableFile(stream, {
      type: "text/csv; charset=utf-8",
      disposition: `attachment; filename="${filename}"`,
    });
  }

  @Get("backend-health")
  @Perm("rooms.read")
  backendHealth() {
    return this.reports.backendHealth();
  }
}
