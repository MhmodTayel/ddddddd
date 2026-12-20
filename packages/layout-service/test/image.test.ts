import { createHash } from "node:crypto";
import { LAYOUT_LIMITS } from "@flowgate/protocol";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { AssetRejectedError, processImage, sanitizeSvg } from "../src/index.ts";

const raster = (w = 100, h = 60) =>
  sharp({ create: { width: w, height: h, channels: 3, background: "#4f46e5" } });

async function rejects(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AssetRejectedError);
    return (e as AssetRejectedError).code;
  }
  throw new Error("expected rejection");
}

const SVG_EVIL = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 50" width="100" height="50" onload="alert(1)">
  <script>alert(1)</script>
  <style>@import url(https://evil.example/x.css);</style>
  <foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><iframe src="https://evil.example"></iframe></div></foreignObject>
  <image href="https://evil.example/x.png" width="10" height="10"/>
  <a xlink:href="javascript:alert(1)"><rect width="10" height="10" fill="red" onclick="alert(1)"/></a>
  <defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>
  <rect width="100" height="50" fill="url(#g)" style="fill:url(https://evil.example/x)"/>
  <rect width="20" height="20" fill="url(https://evil.example/f)"/>
  <circle cx="25" cy="25" r="10" fill="#0a0" />
  <text x="5" y="5">Hi &amp; bye</text>
</svg>`;

describe("processImage: rasters", () => {
  it("re-encodes PNG with EXIF to WebP and strips the metadata", async () => {
    const png = await raster()
      .withExif({ IFD0: { Copyright: "SECRET-OWNER", Artist: "GPS-ARTIST" } })
      .png()
      .toBuffer();
    expect((await sharp(png).metadata()).exif).toBeDefined();
    const out = await processImage(png, "image");
    expect(out.mime).toBe("image/webp");
    expect(out.ext).toBe("webp");
    expect([out.width, out.height]).toEqual([100, 60]);
    const meta = await sharp(out.bytes).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(Buffer.from(out.bytes).includes("SECRET-OWNER")).toBe(false);
    expect(out.sha256).toBe(createHash("sha256").update(out.bytes).digest("hex"));
  });

  it("applies EXIF orientation before stripping it", async () => {
    const jpg = await raster(100, 60).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const out = await processImage(jpg, "image");
    expect([out.width, out.height]).toEqual([60, 100]);
  });

  it("accepts JPEG, WebP, AVIF and GIF (first frame)", async () => {
    const inputs = {
      jpeg: await raster().jpeg().toBuffer(),
      webp: await raster().webp().toBuffer(),
      avif: await raster().avif().toBuffer(),
      gif: await raster().gif().toBuffer(),
    };
    for (const [name, buf] of Object.entries(inputs)) {
      const out = await processImage(buf, "image");
      expect(out.mime, name).toBe("image/webp");
      expect([out.width, out.height], name).toEqual([100, 60]);
    }
  });

  it("animated GIF → first frame only", async () => {
    const frames = await Promise.all(
      ["#ff0000", "#00ff00"].map((c) =>
        sharp({ create: { width: 20, height: 20, channels: 3, background: c } })
          .raw()
          .toBuffer(),
      ),
    );
    const gif = await sharp(Buffer.concat(frames), {
      raw: { width: 20, height: 40, channels: 3, pageHeight: 20 },
    })
      .gif()
      .toBuffer();
    expect((await sharp(gif).metadata()).pages).toBe(2);
    const out = await processImage(gif, "image");
    expect([out.width, out.height]).toEqual([20, 20]);
    expect((await sharp(out.bytes).metadata()).pages ?? 1).toBe(1);
  });

  it("downsizes to imageMaxPx without enlarging", async () => {
    const wide = await raster(4000, 100).png().toBuffer();
    const out = await processImage(wide, "background");
    expect(out.width).toBe(LAYOUT_LIMITS.imageMaxPx);
    expect(out.height).toBe(64);
    const small = await processImage(await raster(10, 10).png().toBuffer(), "logo");
    expect(small.width).toBe(10);
  });

  it("favicon → 64×64 PNG", async () => {
    const out = await processImage(await raster(200, 100).png().toBuffer(), "favicon");
    expect(out.mime).toBe("image/png");
    expect(out.ext).toBe("png");
    expect([out.width, out.height]).toEqual([64, 64]);
    const meta = await sharp(out.bytes).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["png", 64, 64]);
  });
});

describe("processImage: rejections", () => {
  it("oversize is rejected (image vs background limits)", async () => {
    const noise = await sharp(
      Buffer.alloc(900 * 900 * 3).map(() => Math.floor(Math.random() * 256)),
      {
        raw: { width: 900, height: 900, channels: 3 },
      },
    )
      .png()
      .toBuffer();
    expect(noise.length).toBeGreaterThan(LAYOUT_LIMITS.backgroundBytes);
    expect(await rejects(processImage(noise, "image"))).toBe("PAYLOAD_TOO_LARGE");
    expect(await rejects(processImage(noise, "background"))).toBe("PAYLOAD_TOO_LARGE");
    const mid = Buffer.concat([noise.subarray(0, LAYOUT_LIMITS.imageBytes + 10)]);
    expect(await rejects(processImage(mid, "logo"))).toBe("PAYLOAD_TOO_LARGE");
  });

  it("a renamed .png that is really HTML is rejected", async () => {
    const html = Buffer.from("<html><body><script>alert(1)</script></body></html>");
    expect(await rejects(processImage(html, "image"))).toBe("UNSUPPORTED_MEDIA");
    const polyglot = Buffer.from('<html><svg xmlns="http://www.w3.org/2000/svg"></svg></html>');
    expect(await rejects(processImage(polyglot, "logo"))).toBe("UNSUPPORTED_MEDIA");
  });

  it("other formats and junk are rejected", async () => {
    expect(await rejects(processImage(Buffer.from("%PDF-1.7 hello"), "image"))).toBe(
      "UNSUPPORTED_MEDIA",
    );
    expect(await rejects(processImage(Buffer.from("MZ\x90\x00"), "image"))).toBe(
      "UNSUPPORTED_MEDIA",
    );
    expect(await rejects(processImage(new Uint8Array(), "image"))).toBe("INVALID_IMAGE");
  });

  it("a truncated image with valid magic bytes is INVALID_IMAGE", async () => {
    const png = await raster().png().toBuffer();
    expect(await rejects(processImage(png.subarray(0, 40), "image"))).toBe("INVALID_IMAGE");
    expect(
      await rejects(
        processImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(50)]), "image"),
      ),
    ).toBe("INVALID_IMAGE");
  });

  it("SVG with an entity declaration is rejected", async () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&x;</text></svg>`;
    expect(await rejects(processImage(Buffer.from(xxe), "logo"))).toBe("UNSUPPORTED_MEDIA");
  });
});

describe("processImage: SVG", () => {
  it("logo: sanitised, viewBox kept, still an SVG", async () => {
    const out = await processImage(Buffer.from(SVG_EVIL), "logo");
    expect(out.mime).toBe("image/svg+xml");
    expect(out.ext).toBe("svg");
    const text = Buffer.from(out.bytes).toString("utf8");
    expect(text).toContain('viewBox="0 0 100 50"');
    expect(text).toContain("<linearGradient");
    expect(text).toContain('fill="url(#g)"');
    expect(text).toContain("Hi &amp; bye");
    expect(text).not.toMatch(
      /script|onload|onclick|foreignObject|iframe|<style|<image|evil\.example|javascript:|<a[\s>]|style=/i,
    );
    expect([out.width, out.height]).toEqual([100, 50]);
    expect(out.sha256).toBe(createHash("sha256").update(out.bytes).digest("hex"));
  });

  it("logo: external fill url() is dropped, internal kept", () => {
    const s = sanitizeSvg(SVG_EVIL);
    expect(s).not.toContain("evil.example");
    expect(s).toContain('fill="url(#g)"');
  });

  it("logo without a viewBox is rejected", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`;
    expect(await rejects(processImage(Buffer.from(svg), "logo"))).toBe("INVALID_IMAGE");
  });

  it("SVG for a background is rasterised to WebP", async () => {
    const out = await processImage(Buffer.from(SVG_EVIL), "background");
    expect(out.mime).toBe("image/webp");
    const meta = await sharp(out.bytes).metadata();
    expect(meta.format).toBe("webp");
  });

  it("SVG for an image block is rasterised; for a favicon it becomes a 64×64 PNG", async () => {
    expect((await processImage(Buffer.from(SVG_EVIL), "image")).mime).toBe("image/webp");
    const fav = await processImage(Buffer.from(SVG_EVIL), "favicon");
    expect([fav.mime, fav.width, fav.height]).toEqual(["image/png", 64, 64]);
  });

  it("garbage SVG after sanitisation is rejected", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script>x</script>`;
    const out = await processImage(Buffer.from(svg), "logo").catch((e) => e);
    // Unterminated but harmless: either a clean (script-free) logo or a rejection.
    if (out instanceof AssetRejectedError) expect(out.code).toBe("INVALID_IMAGE");
    else expect(Buffer.from(out.bytes).toString()).not.toContain("script");
  });
});
