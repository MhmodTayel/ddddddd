import { Controller, HttpCode, Inject, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { type AuthedRequest, Perm } from "../auth/auth.guard.ts";
import { issue, validationFailed } from "../errors.ts";
import { AssetsService } from "./assets.service.ts";

@Controller("admin/v1/assets")
export class AssetsController {
  constructor(@Inject(AssetsService) private readonly assets: AssetsService) {}

  @Post()
  @HttpCode(201)
  @Perm("assets.write")
  async upload(@Req() req: AuthedRequest) {
    const mp = req as FastifyRequest & {
      isMultipart?: () => boolean;
      parts?: () => AsyncIterable<{
        type: string;
        fieldname: string;
        filename?: string;
        value?: unknown;
        toBuffer?: () => Promise<Buffer>;
      }>;
    };
    if (!mp.isMultipart?.() || !mp.parts)
      throw validationFailed([issue("", "multipart", "multipart/form-data required")]);
    let file: Buffer | null = null;
    let name: string | null = null;
    let kind: unknown;
    for await (const part of mp.parts()) {
      if (part.type === "file" && part.fieldname === "file" && part.toBuffer) {
        name = part.filename ?? null;
        file = await part.toBuffer();
      } else if (part.type === "field" && part.fieldname === "kind") {
        kind = part.value;
      } else if (part.type === "file" && part.toBuffer) {
        await part.toBuffer(); // drain unknown files
      }
    }
    if (!file) throw validationFailed([issue("file", "required", "file part is required")]);
    return this.assets.upload(file, kind, name, req.user.id);
  }
}
