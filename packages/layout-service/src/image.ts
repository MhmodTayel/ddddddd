import { createHash } from "node:crypto";
import type { AssetKind } from "@flowgate/protocol";
import { LAYOUT_LIMITS } from "@flowgate/protocol";
import sanitizeHtml from "sanitize-html";
import sharp from "sharp";
import { AssetRejectedError, type ProcessedImage } from "./errors.ts";
import { hasControlChars } from "./urls.ts";

type Sniffed = "png" | "jpeg" | "webp" | "avif" | "gif" | "svg";

const WEBP_QUALITY = 82;
const MAX_INPUT_PIXELS = 64_000_000;

const ascii = (b: Uint8Array, from: number, to: number): string =>
  String.fromCharCode(...b.subarray(from, to));

function sniffSvg(b: Uint8Array): boolean {
  let head = new TextDecoder("utf-8", { fatal: false }).decode(b.subarray(0, 4096));
  head = head.replace(/^\uFEFF/, "");
  if (/<!ENTITY/i.test(head)) return false;
  return /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>[]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(
    head,
  );
}

/** Real type from magic bytes (never the file name or declared mime). */
export function sniffImage(b: Uint8Array): Sniffed | null {
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 4) === "PNG") return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(ascii(b, 0, 6))) return "gif";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "webp";
  if (b.length >= 12 && ascii(b, 4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(b, 8, 12)))
    return "avif";
  if (sniffSvg(b)) return "svg";
  return null;
}

// ---------- SVG ----------

const SVG_TAGS = [
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "title",
  "desc",
  "text",
  "tspan",
];
const SVG_ATTRS = [
  "viewBox",
  "width",
  "height",
  "xmlns",
  "preserveAspectRatio",
  "id",
  "class",
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "dx",
  "dy",
  "points",
  "transform",
  "fill",
  "fill-opacity",
  "fill-rule",
  "clip-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "fx",
  "fy",
  "clip-path",
  "clipPathUnits",
  "mask",
  "maskUnits",
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "href",
  "xlink:href",
];
const SVG_VALUE = /^[^<>]{0,2000}$/;
const URL_FUNC = /url\(([^)]*)\)/gi;

function svgAttr(name: string, value: string): string | null {
  if (
    !SVG_VALUE.test(value) ||
    hasControlChars(value) ||
    /javascript:|data:|vbscript:|&#|\\/i.test(value)
  )
    return null;
  if (name === "href" || name === "xlink:href") {
    return /^#[A-Za-z][\w-]{0,63}$/.test(value.trim()) ? value.trim() : null; // internal refs only
  }
  for (const m of value.matchAll(URL_FUNC)) {
    if (!/^\s*#[A-Za-z][\w-]{0,63}\s*$/.test(m[1] ?? "")) return null;
  }
  return value;
}

/** Allowlist SVG sanitizer: no script, foreignObject, style, external references or handlers. */
export function sanitizeSvg(svg: string): string {
  const out = sanitizeHtml(svg, {
    allowedTags: SVG_TAGS,
    allowedAttributes: { "*": SVG_ATTRS },
    allowedSchemes: [],
    allowedSchemesAppliedToAttributes: [],
    nonTextTags: [
      "script",
      "style",
      "foreignObject",
      "iframe",
      "object",
      "embed",
      "audio",
      "video",
      "image",
      "a",
    ],
    parser: { xmlMode: true, lowerCaseTags: false, lowerCaseAttributeNames: false },
    selfClosing: ["path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "stop"],
    transformTags: {
      "*": (tagName, attribs) => {
        const kept: Record<string, string> = {};
        for (const [k, v] of Object.entries(attribs)) {
          const clean = svgAttr(k, v);
          if (clean !== null) kept[k] = clean;
        }
        if (tagName === "svg") kept.xmlns = "http://www.w3.org/2000/svg";
        return { tagName, attribs: kept };
      },
    },
  });
  return out.trim();
}

// ---------- processing ----------

function done(
  bytes: Buffer,
  mime: ProcessedImage["mime"],
  ext: ProcessedImage["ext"],
  width: number,
  height: number,
  limit: number,
): ProcessedImage {
  if (bytes.length > limit) {
    throw new AssetRejectedError(
      "PAYLOAD_TOO_LARGE",
      `Processed image is ${bytes.length} bytes; the limit is ${limit}.`,
    );
  }
  return {
    bytes: new Uint8Array(bytes),
    mime,
    ext,
    width,
    height,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function rasterize(
  source: Buffer,
  kind: AssetKind,
  limit: number,
  format: "svg" | "raster",
): Promise<ProcessedImage> {
  const max = LAYOUT_LIMITS.imageMaxPx;
  try {
    let img = sharp(source, {
      limitInputPixels: MAX_INPUT_PIXELS,
      ...(format === "svg" ? { density: 144 } : {}),
    }).rotate(); // apply EXIF orientation, then metadata is dropped by the re-encode
    if (kind === "favicon") {
      img = img.resize(64, 64, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } });
      const r = await img.png().toBuffer({ resolveWithObject: true });
      return done(r.data, "image/png", "png", r.info.width, r.info.height, limit);
    }
    img = img.resize({ width: max, height: max, fit: "inside", withoutEnlargement: true });
    const r = await img.webp({ quality: WEBP_QUALITY }).toBuffer({ resolveWithObject: true });
    return done(r.data, "image/webp", "webp", r.info.width, r.info.height, limit);
  } catch (e) {
    if (e instanceof AssetRejectedError) throw e;
    throw new AssetRejectedError("INVALID_IMAGE", "The image could not be decoded.");
  }
}

async function svgLogo(clean: string, limit: number): Promise<ProcessedImage> {
  const buf = Buffer.from(clean, "utf8");
  try {
    const meta = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (!meta.width || !meta.height) throw new Error("no size");
    if (!/viewBox\s*=/.test(clean)) {
      throw new AssetRejectedError("INVALID_IMAGE", "The SVG logo needs a viewBox.");
    }
    return done(buf, "image/svg+xml", "svg", meta.width, meta.height, limit);
  } catch (e) {
    if (e instanceof AssetRejectedError) throw e;
    throw new AssetRejectedError("INVALID_IMAGE", "The SVG could not be parsed.");
  }
}

/**
 * Sniff the real type (magic bytes, not the file name), enforce LAYOUT_LIMITS, strip metadata,
 * re-encode raster images to WebP (favicon: PNG 64×64), sanitize SVG (logos only; otherwise
 * rasterize or reject). Throws AssetRejectedError.
 */
export async function processImage(input: Uint8Array, kind: AssetKind): Promise<ProcessedImage> {
  const limit = kind === "background" ? LAYOUT_LIMITS.backgroundBytes : LAYOUT_LIMITS.imageBytes;
  if (!(input instanceof Uint8Array) || input.length === 0) {
    throw new AssetRejectedError("INVALID_IMAGE", "Empty upload.");
  }
  if (input.length > limit) {
    throw new AssetRejectedError("PAYLOAD_TOO_LARGE", `The file is larger than ${limit} bytes.`);
  }
  const type = sniffImage(input);
  if (!type) {
    throw new AssetRejectedError(
      "UNSUPPORTED_MEDIA",
      "Only PNG, JPEG, WebP, AVIF, GIF and SVG images are accepted.",
    );
  }
  if (type === "svg") {
    const clean = sanitizeSvg(new TextDecoder("utf-8").decode(input).replace(/^\uFEFF/, ""));
    if (!/^<svg[\s>]/.test(clean))
      throw new AssetRejectedError("INVALID_IMAGE", "No usable <svg> element.");
    if (kind === "logo") return svgLogo(clean, limit);
    return rasterize(Buffer.from(clean, "utf8"), kind, limit, "svg");
  }
  return rasterize(Buffer.from(input), kind, limit, "raster");
}
