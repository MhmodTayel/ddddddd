export interface ProcessedImage {
  bytes: Uint8Array;
  mime: "image/webp" | "image/svg+xml" | "image/png";
  ext: "webp" | "svg" | "png";
  width: number;
  height: number;
  sha256: string; // hex
}

export class AssetRejectedError extends Error {
  constructor(
    readonly code: "UNSUPPORTED_MEDIA" | "PAYLOAD_TOO_LARGE" | "INVALID_IMAGE",
    message: string,
  ) {
    super(message);
  }
}
