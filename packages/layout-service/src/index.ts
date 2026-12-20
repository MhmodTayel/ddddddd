/**
 * @flowgate/layout-service — server-side layout validation, sanitization and asset processing
 * (ADR-0018). ARCHITECT-OWNED SIGNATURES: implementers fill in the bodies; do not change names or
 * shapes (the admin API codes against them in parallel). Implementations live in sibling modules.
 */
export { contrastIssues } from "./contrast.ts";
export { scopeTemplateCss } from "./css.ts";
export { AssetRejectedError, type ProcessedImage } from "./errors.ts";
export { sanitizeTemplateHtml } from "./html.ts";
export { processImage, sanitizeSvg, sniffImage } from "./image.ts";
export type { LayoutPolicy } from "./types.ts";
export { validateLayout } from "./validate.ts";
