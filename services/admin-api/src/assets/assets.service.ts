import { randomUUID } from "node:crypto";
import { insertAsset, writeAudit } from "@flowgate/db";
import { AssetRejectedError, processImage } from "@flowgate/layout-service";
import type { AssetKind, AssetRef, AssetUploadResponse } from "@flowgate/protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { ObjectStore } from "../storage.ts";
import { CONFIG, POOL } from "../tokens.ts";

export const ASSET_KINDS: readonly AssetKind[] = ["logo", "background", "image", "favicon"];

@Injectable()
export class AssetsService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(ObjectStore) private readonly store: ObjectStore,
  ) {}

  async upload(
    bytes: Uint8Array,
    kind: unknown,
    originalName: string | null,
    actor: string,
  ): Promise<AssetUploadResponse> {
    if (typeof kind !== "string" || !(ASSET_KINDS as readonly string[]).includes(kind))
      throw validationFailed([issue("kind", "invalid", ASSET_KINDS.join(" | "))]);
    if (bytes.byteLength === 0) throw validationFailed([issue("file", "required", "empty file")]);
    let img: Awaited<ReturnType<typeof processImage>>;
    try {
      img = await processImage(bytes, kind as AssetKind);
    } catch (err) {
      if (err instanceof AssetRejectedError) {
        if (err.code === "PAYLOAD_TOO_LARGE")
          throw new AdminError("PAYLOAD_TOO_LARGE", err.message);
        if (err.code === "UNSUPPORTED_MEDIA")
          throw new AdminError("UNSUPPORTED_MEDIA", err.message);
        throw new AdminError("VALIDATION_FAILED", err.message, [
          issue("file", "invalid_image", err.message),
        ]);
      }
      throw err;
    }
    const objectKey = `assets/${img.sha256}.${img.ext}`;
    await this.store.put(objectKey, img.bytes, img.mime);
    const id = await insertAsset(this.pool, {
      id: `ast-${randomUUID()}`,
      tenantId: this.cfg.tenantId,
      sha256: img.sha256,
      mime: img.mime,
      bytes: img.bytes.byteLength,
      width: img.width,
      height: img.height,
      objectKey,
      originalName,
      uploadedBy: actor,
    });
    await writeAudit(this.pool, {
      actor,
      action: "asset.upload",
      entity: "asset",
      entityId: id,
      after: { sha256: img.sha256, kind, mime: img.mime, bytes: img.bytes.byteLength },
    });
    const asset: AssetRef = {
      id,
      url: `${this.cfg.assetsBaseUrl}/${objectKey}`,
      sha256: img.sha256,
      mime: img.mime,
      width: img.width,
      height: img.height,
    };
    return { asset };
  }
}
