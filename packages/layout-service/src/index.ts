/**
 * @flowgate/layout-service — server-side layout validation, sanitization and asset processing
 * (ADR-0018). ARCHITECT-OWNED SIGNATURES: implementers fill in the bodies; do not change names or
 * shapes (the admin API codes against them in parallel).
 */
import type {
  AssetKind,
  LayoutDoc,
  LayoutValidationResult,
  ValidationIssue,
} from "@flowgate/protocol";

export interface LayoutPolicy {
  /** Assets must be served from here (https, or http://localhost in dev). */
  assetOrigin: string;
  /** Hosts allowed in links (markdown, link-button, <a href>); https only. */
  allowedLinkHosts: string[];
}

/**
 * Full publish-time check: JSON schema of LayoutDoc, LAYOUT_LIMITS, mode/page/template
 * consistency, exactly one queue-status (blocks) or the required slot in every locale (html),
 * copy placeholders, colour formats, URL allowlists, asset origin, WCAG contrast
 * (error < 3:1, warning < 4.5:1). Returns the sanitized document.
 */
export function validateLayout(_input: unknown, _policy: LayoutPolicy): LayoutValidationResult {
  throw new Error("not implemented");
}

/** Allowlist HTML sanitizer for html-mode templates. Never throws on bad input. */
export function sanitizeTemplateHtml(
  _html: string,
  _policy: LayoutPolicy,
): { html: string; removed: string[]; slots: string[] } {
  throw new Error("not implemented");
}

/** Scope CSS under `.fg-custom`, drop @import, external url(), and fixed overlays. */
export function scopeTemplateCss(
  _css: string,
  _policy: LayoutPolicy,
): { css: string; removed: string[] } {
  throw new Error("not implemented");
}

/** WCAG contrast checks for every colour scheme the layout shows. */
export function contrastIssues(_doc: LayoutDoc): ValidationIssue[] {
  throw new Error("not implemented");
}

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

/**
 * Sniff the real type (magic bytes, not the file name), enforce LAYOUT_LIMITS, strip metadata,
 * re-encode raster images to WebP (favicon: PNG 64×64), sanitize SVG (logos only; otherwise
 * rasterize or reject). Throws AssetRejectedError.
 */
export async function processImage(_input: Uint8Array, _kind: AssetKind): Promise<ProcessedImage> {
  throw new Error("not implemented");
}
