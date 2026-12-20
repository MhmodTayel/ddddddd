// Renders the original SVG compositions (scripts/svg.mjs) to WebP with Playwright/Chromium and
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { concertGlow, heroBanner, logo, partner, stadiumNight } from "./svg.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = new URL("../", import.meta.url).pathname;
mkdirSync(`${root}assets`, { recursive: true });
mkdirSync(`${root}src/assets`, { recursive: true });

const L = (mark, word, color, accent, text) => logo({ mark, word, color, accent, text });
/** [id, svg, width, height, quality, alt en, alt ar] */
const ASSETS = [
  ["stadium-night-bg", stadiumNight(), 1600, 900, 0.8, "", ""],
  [
    "stadium-night-logo",
    L("hex", "ARENA", "#c6ff3d", "#0a1230", "#ffffff"),
    480,
    120,
    0.92,
    "Arena logo (placeholder)",
    "شعار الساحة (نموذج)",
  ],
  ["concert-bg", concertGlow(), 1600, 900, 0.8, "", ""],
  [
    "concert-logo",
    L("circle", "LIVE", "#ffffff", "#b0147a", "#ffffff"),
    480,
    120,
    0.92,
    "Live logo (placeholder)",
    "شعار الحفل (نموذج)",
  ],
  [
    "minimal-logo",
    L("square", "Brand", "#111827", "#ffffff", "#111827"),
    480,
    120,
    0.92,
    "Brand logo (placeholder)",
    "شعار العلامة (نموذج)",
  ],
  [
    "hero-banner",
    heroBanner(),
    1600,
    640,
    0.82,
    "Abstract sunrise over geometric hills",
    "تكوين هندسي مجرد لشروق الشمس فوق التلال",
  ],
  [
    "hero-banner-logo",
    L("tri", "Summit", "#0f766e", "#ffffff", "#0f172a"),
    480,
    120,
    0.92,
    "Summit logo (placeholder)",
    "شعار القمة (نموذج)",
  ],
  [
    "info-sidebar-logo",
    L("hex", "Venue", "#1d4ed8", "#ffffff", "#0f172a"),
    480,
    120,
    0.92,
    "Venue logo (placeholder)",
    "شعار المكان (نموذج)",
  ],
  [
    "partners-logo",
    L("circle", "Festival", "#c2410c", "#ffffff", "#1c1917"),
    480,
    120,
    0.92,
    "Festival logo (placeholder)",
    "شعار المهرجان (نموذج)",
  ],
  ["partner-a", partner({ letter: "a", color: "#475569" }), 280, 80, 0.92, "Partner A", "الشريك أ"],
  ["partner-b", partner({ letter: "b", color: "#475569" }), 280, 80, 0.92, "Partner B", "الشريك ب"],
  ["partner-c", partner({ letter: "c", color: "#475569" }), 280, 80, 0.92, "Partner C", "الشريك ج"],
  [
    "html-starter-logo",
    L("square", "Your Brand", "#4f46e5", "#ffffff", "#1e1b4b"),
    480,
    120,
    0.92,
    "Your brand logo (placeholder)",
    "شعار علامتك (نموذج)",
  ],
];

const browser = await chromium.launch();
const page = await browser.newPage();
const manifest = {};
for (const [id, svg, w, h, q, altEn, altAr] of ASSETS) {
  const dataUrl = await page.evaluate(
    async ({ svg, w, h, q }) => {
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      c.getContext("2d").drawImage(img, 0, 0, w, h);
      return c.toDataURL("image/webp", q);
    },
    { svg, w, h, q },
  );
  const bytes = Buffer.from(dataUrl.split(",")[1], "base64");
  writeFileSync(`${root}assets/${id}.webp`, bytes);
  manifest[id] = {
    file: `${id}.webp`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    width: w,
    height: h,
    bytes: bytes.length,
    alt: { en: altEn, ar: altAr },
  };
  console.log(id.padEnd(22), `${(bytes.length / 1024).toFixed(1)} KB`);
}
await browser.close();
writeFileSync(`${root}src/assets/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
