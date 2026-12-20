// Screenshots every preset in the queue page's mock mode, then builds the WebP thumbnails
// (assets/thumbnails) and the contact sheet (screenshots/gallery.png).
// Prerequisite: `pnpm --filter @flowgate/queue-page build`.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = new URL("../", import.meta.url).pathname;
const out = `${root}screenshots/`;
mkdirSync(out, { recursive: true });
mkdirSync(`${root}assets/thumbnails`, { recursive: true });

const PRESETS = [
  ["classic", "Classic", "كلاسيكي"],
  ["stadium-night", "Stadium night", "ليلة الملعب"],
  ["concert", "Concert", "حفل موسيقي"],
  ["minimal", "Minimal", "بسيط"],
  ["hero-banner", "Hero banner", "لافتة رئيسية"],
  ["info-sidebar", "Info sidebar", "شريط معلومات جانبي"],
  ["partners", "Partners", "الشركاء"],
  ["html-starter", "HTML starter", "قالب HTML مبدئي"],
];
const PRE_QUEUE = new Set(["stadium-night", "concert"]);

const PORT = 4181;
const server = spawn("pnpm", ["exec", "vite", "preview", "--port", String(PORT), "--strictPort"], {
  cwd: `${root}../../apps/queue-page`,
  stdio: "ignore",
});
const base = `http://localhost:${PORT}/`;
for (let i = 0; i < 60; i++) {
  try {
    await fetch(base);
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

const MOBILE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const shots = [];
for (const [id] of PRESETS) {
  shots.push([`${id}-waiting-en-mobile`, id, "lang=en&t=3&speed=15", MOBILE, 2, "waiting", 3500]);
  shots.push([`${id}-waiting-ar-desktop`, id, "lang=ar&t=3&speed=15", DESKTOP, 1, "waiting", 3500]);
  if (PRE_QUEUE.has(id)) {
    shots.push([`${id}-prequeue-en-mobile`, id, "lang=en&t=-5000", MOBILE, 2, "prequeue", 2500]);
  }
}

const browser = await chromium.launch();
let failed = 0;
for (const [name, id, query, viewport, scale, state, settle] of shots) {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: scale,
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("response", (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.url()}`));
  await page.goto(`${base}?mock=1&preset=${id}&${query}`);
  try {
    await page.waitForSelector(`[data-state="${state}"]`, { timeout: 20000 });
  } catch {
    console.error(`!! ${name}: state ${state} never appeared`);
    failed++;
  }
  await page.waitForTimeout(settle);
  await page.screenshot({ path: `${out}${name}.png`, fullPage: true });
  if (errors.length) console.error(`!! ${name}:\n  ${errors.join("\n  ")}`);
  await ctx.close();
  console.log("ok", name);
}
server.kill();

// Thumbnails (top of the EN mobile shot, 260 px wide, WebP) + contact sheet.
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const dataUrl = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
const thumbs = {};
await page.setContent("<body></body>");
for (const [id] of PRESETS) {
  const png = dataUrl(`${out}${id}-waiting-en-mobile.png`);
  const webp = await page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const w = 260;
    const h = 420;
    const sh = Math.min(img.height, (img.width * h) / w); // crop: keep the top of the page
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, img.width, sh, 0, 0, w, (sh / img.width) * w);
    return c.toDataURL("image/webp", 0.82);
  }, png);
  const bytes = Buffer.from(webp.split(",")[1], "base64");
  writeFileSync(`${root}assets/thumbnails/${id}.webp`, bytes);
  thumbs[id] = webp;
}
const cards = PRESETS.map(
  ([id, en, ar]) =>
    `<figure><img src="${thumbs[id]}"><figcaption><b>${en}</b><span dir="rtl">${ar}</span></figcaption></figure>`,
).join("");
await page.setContent(`<style>
  body{margin:0;padding:28px;background:#eef0f5;font:14px system-ui,sans-serif;color:#111}
  h1{font-size:20px;margin:0 0 18px} .g{display:grid;grid-template-columns:repeat(4,260px);gap:24px;justify-content:center}
  figure{margin:0} img{display:block;width:260px;height:420px;border-radius:14px;box-shadow:0 4px 18px #0003;border:1px solid #0002}
  figcaption{display:flex;justify-content:space-between;padding:8px 4px 0}
</style><h1>FlowGate waiting-room presets (EN, mobile)</h1><div class="g">${cards}</div>`);
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}gallery.png`, fullPage: true });
await browser.close();
process.exit(failed ? 1 : 0);
