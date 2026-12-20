// Playwright screenshots of the mock flow. Run after `pnpm build`.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const out = new URL("../screenshots/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });

const PORT = 4179;
const server = spawn("pnpm", ["exec", "vite", "preview", "--port", String(PORT), "--strictPort"], {
  cwd: new URL("..", import.meta.url).pathname,
  stdio: "ignore",
});
const base = `http://localhost:${PORT}/`;
for (let i = 0; i < 50; i++) {
  try {
    await fetch(base);
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

const MOBILE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
// [file, query, viewport, colorScheme, waitForState, settle ms]
const shots = [
  ["01-prequeue-en-mobile", "mock=1&lang=en&t=-6137", MOBILE, "light", "prequeue", 400],
  ["02-waiting-ar-mobile", "mock=1&lang=ar&t=3&speed=15", MOBILE, "light", "waiting", 3200],
  ["03-waiting-ar-dark-mobile", "mock=1&lang=ar&t=3&speed=15", MOBILE, "dark", "waiting", 3200],
  ["04-your-turn-en-mobile", "mock=1&lang=en&t=200", MOBILE, "light", "your_turn", 900],
  [
    "05-paused-en-mobile",
    "mock=1&lang=en&scenario=paused&t=3&speed=15&at=8",
    MOBILE,
    "light",
    "paused",
    3200,
  ],
  [
    "06-expired-en-mobile",
    "mock=1&lang=en&scenario=expired&window=2&t=200",
    MOBILE,
    "light",
    "expired",
    600,
  ],
  ["07-ended-en-mobile", "mock=1&lang=en&scenario=ended&t=20", MOBILE, "light", "ended", 600],
  [
    "08-offline-en-mobile",
    "mock=1&lang=en&scenario=offline&t=3&speed=15&at=8",
    MOBILE,
    "light",
    "error_offline",
    600,
  ],
  ["09-drawing-en-mobile", "preview=1&state=drawing&lang=en", MOBILE, "light", "drawing", 300],
  [
    "10-challenge-captcha-en-mobile",
    "mock=1&lang=en&scenario=captcha",
    MOBILE,
    "light",
    "challenge",
    800,
  ],
  ["11-waiting-en-desktop", "mock=1&lang=en&t=3&speed=15", DESKTOP, "light", "waiting", 3200],
  ["12-prequeue-ar-desktop", "mock=1&lang=ar&t=-6137", DESKTOP, "light", "prequeue", 400],
  [
    "13-welcome-back-en-mobile",
    "mock=1&lang=en&existing=1&t=3&speed=15",
    MOBILE,
    "light",
    "waiting",
    3200,
  ],
  [
    "14-hide-users-ahead-en-mobile",
    "mock=1&lang=en&hideahead=1&t=3&speed=15",
    MOBILE,
    "light",
    "waiting",
    3200,
  ],
  ["15-pow-progress-en-mobile", "mock=1&lang=en&pow=8", MOBILE, "light", "challenge", 3300],
  [
    "20-blocks-waiting-en-mobile",
    "mock=1&layout=blocks&lang=en&t=3&speed=15",
    MOBILE,
    "light",
    "waiting",
    3500,
  ],
  [
    "21-blocks-prequeue-en-mobile",
    "mock=1&layout=blocks&lang=en&t=-5000",
    MOBILE,
    "light",
    "prequeue",
    2500,
  ],
  [
    "22-blocks-waiting-ar-desktop",
    "mock=1&layout=blocks&lang=ar&t=3&speed=15",
    DESKTOP,
    "light",
    "waiting",
    3500,
  ],
  [
    "23-blocks-waiting-ar-desktop-dark",
    "mock=1&layout=blocks&lang=ar&t=3&speed=15",
    DESKTOP,
    "dark",
    "waiting",
    3500,
  ],
  [
    "30-html-waiting-en-mobile",
    "mock=1&layout=html&lang=en&t=3&speed=15",
    MOBILE,
    "light",
    "waiting",
    3500,
  ],
  [
    "31-html-waiting-ar-desktop",
    "mock=1&layout=html&lang=ar&t=3&speed=15",
    DESKTOP,
    "light",
    "waiting",
    3500,
  ],
];

const browser = await chromium.launch();
let failed = 0;
for (const [name, query, viewport, colorScheme, state, settle] of shots) {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    colorScheme,
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${base}?${query}`);
  try {
    await page.waitForSelector(`[data-state="${state}"]`, { timeout: 20000 });
  } catch {
    console.error(`!! ${name}: state ${state} never appeared`);
    failed++;
  }
  await page.waitForTimeout(settle);
  await page.screenshot({ path: `${out}${name}.png`, fullPage: true });
  if (errors.length) console.error(`!! ${name} console errors:\n  ${errors.join("\n  ")}`);
  await ctx.close();
  console.log("ok", name);
}
await browser.close();
server.kill();
process.exit(failed ? 1 : 0);
