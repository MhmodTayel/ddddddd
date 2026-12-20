import type { AssetKind } from "@flowgate/protocol";
import { LAYOUT_LIMITS } from "@flowgate/protocol";

export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/svg+xml",
] as const;

export type UploadProblem = "type" | "size" | "empty";

/** Size limit in bytes of an asset kind (admin.ts / LAYOUT_LIMITS). */
export const sizeLimit = (kind: AssetKind): number =>
  kind === "background" ? LAYOUT_LIMITS.backgroundBytes : LAYOUT_LIMITS.imageBytes;

/** Client-side pre-check so the user gets an instant, specific message; the API stays authoritative. */
export function checkImageFile(
  file: Pick<File, "type" | "size">,
  kind: AssetKind,
): UploadProblem | null {
  if (!(IMAGE_TYPES as readonly string[]).includes(file.type)) return "type";
  if (file.size === 0) return "empty";
  if (file.size > sizeLimit(kind)) return "size";
  return null;
}
