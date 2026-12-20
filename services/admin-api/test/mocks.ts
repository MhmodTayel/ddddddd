import { createHash } from "node:crypto";
import type { LayoutValidationResult } from "@flowgate/protocol";

/**
 * Plausible stand-ins for the layout-service functions (implemented in parallel).
 * Markers: a layout named "INVALID" fails validation; first bytes select the image outcome.
 */
export function mockValidate(input: unknown): LayoutValidationResult {
  const doc = input as { name?: string; mode?: string } | null;
  if (!doc || typeof doc !== "object") return { ok: false, doc: null, issues: [], removed: [] };
  if (doc.name === "INVALID")
    return {
      ok: false,
      doc: null,
      issues: [{ path: "name", code: "mock", message: "mock validation error", severity: "error" }],
      removed: [],
    };
  return {
    ok: true,
    doc: structuredClone(input) as never,
    issues: [{ path: "theme", code: "contrast", message: "low contrast", severity: "warning" }],
    removed: [],
  };
}

export async function mockProcess(input: Uint8Array) {
  const { AssetRejectedError } = await import("@flowgate/layout-service");
  const head = Buffer.from(input.slice(0, 3)).toString("latin1");
  if (head === "GIF") throw new AssetRejectedError("UNSUPPORTED_MEDIA", "GIF is not supported");
  if (head === "BIG") throw new AssetRejectedError("PAYLOAD_TOO_LARGE", "too many pixels");
  if (head === "BAD") throw new AssetRejectedError("INVALID_IMAGE", "cannot decode");
  return {
    bytes: input,
    mime: "image/png" as const,
    ext: "png" as const,
    width: 4,
    height: 4,
    sha256: createHash("sha256").update(input).digest("hex"),
  };
}
