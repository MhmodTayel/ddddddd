// Playwright screenshots of the mock flow. Needs `pnpm build` first (serves dist with vite preview)
// and starts the queue page dev server (port 5173) for the preview iframe.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const out = new URL("../screenshots/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const adminDir = new URL("..", import.meta.url).pathname;
const queueDir = new URL("../../queue-page/", import.meta.url).pathname;

const procs = [
  spawn("pnpm", ["exec", "vite", "--port", "5173", "--strictPort"], {
    cwd: queueDir,
    stdio: "ignore",
    env: { ...process.env, VITE_ADMIN_ORIGIN: "http://localhost:5174" },
  }),
  spawn("pnpm", ["exec", "vite", "preview", "--port", "5174", "--strictPort"], {
    cwd: adminDir,
    stdio: "ignore",
  }),
];
const stop = () => {
  for (const p of procs) p.kill();
};
process.on("exit", stop);
for (const url of ["http://localhost:5173/", "http://localhost:5174/"]) {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

const browser = await chromium.launch();
const base = "http://localhost:5174/?mock=1";

async function open(hash, { dark = false, width = 1440, height = 900 } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    colorScheme: dark ? "dark" : "light",
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGE ERROR", hash, e.message));
  page.on(
    "console",
    (m) => m.type() === "error" && console.log("CONSOLE", hash, m.text().slice(0, 200)),
  );
  await page.goto(`${base}&theme=${dark ? "dark" : "light"}${hash}`);
  return page;
}
const shot = async (page, name, opts = {}) => {
  await page.screenshot({ path: `${out}${name}.png`, ...opts });
  console.log("saved", name);
};
const previewReady = async (page) => {
  const frame = page.frameLocator("iframe");
  await frame.locator("main, [data-state], h1").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(1500);
};

// 1. Rooms list
let p = await open("#/rooms");
await p.getByText("Egypt vs Morocco").first().waitFor();
await shot(p, "01-rooms-list");

// 2. Room editor (general, schedule, flow with errors, publish dialog)
p = await open("#/rooms/egypt-morocco");
await p
  .getByText("Room settings")
  .first()
  .waitFor()
  .catch(() => {});
await p.waitForSelector("text=General");
await shot(p, "02-room-editor-general");
await p.getByRole("tab", { name: "Schedule" }).click();
await p.waitForTimeout(300);
await shot(p, "03-room-editor-schedule");
await p.getByRole("tab", { name: "Flow" }).click();
await p.waitForTimeout(200);
const out1 = p.getByRole("textbox", { name: "Outflow (visitors / minute)" });
await out1.fill("7500");
await out1.press("Enter");
await p.getByRole("button", { name: "Save draft" }).click();
await p.waitForTimeout(600);
await p.getByRole("button", { name: "Publish", exact: true }).click();
await p.waitForTimeout(500);
await shot(p, "04-room-publish-dialog");
await p.context().close();

// 3. Live room (light + dark) and end dialog
p = await open("#/rooms/egypt-morocco/live");
await p.getByText("Waiting now").waitFor();
await p.waitForTimeout(1200);
await shot(p, "05-live-room-light", { fullPage: true });
await p.getByRole("button", { name: "End room" }).click();
await p.waitForTimeout(400);
await shot(p, "06-live-end-dialog");
await p.context().close();
p = await open("#/rooms/egypt-morocco/live", { dark: true });
await p.getByText("Waiting now").waitFor();
await p.waitForTimeout(1200);
await shot(p, "07-live-room-dark", { fullPage: true });
await p.getByRole("button", { name: "Broadcast message" }).click();
await p.waitForTimeout(500);
await shot(p, "08-live-broadcast-drawer-dark");
await p.context().close();

// 4. Layouts: list + preset gallery
p = await open("#/layouts");
await p.getByText("Ready-made themes").waitFor();
await p.waitForTimeout(800);
await shot(p, "09-layouts-gallery", { fullPage: true });
await p.context().close();

// 5. Theme editor with live preview
p = await open("#/layouts/layout-derby-night", { width: 1680, height: 1000 });
await p.getByText("Live preview").waitFor();
await previewReady(p);
await shot(p, "10-theme-editor-preview");
await p.getByText("AR", { exact: true }).click();
await p.waitForTimeout(2500);
await p.getByText("Dark", { exact: true }).last().click();
await p.waitForTimeout(1200);
await shot(p, "11-theme-editor-preview-ar-dark");
await p.getByRole("tab", { name: "Copy" }).click();
await p.waitForTimeout(500);
await shot(p, "12-copy-editor");
await p.context().close();

// 6. Blocks editor
p = await open("#/layouts/layout-concert-hall", { width: 1680, height: 1000 });
await p.getByText("Live preview").waitFor();
await p.getByRole("tab", { name: "Page structure" }).click();
await previewReady(p);
await shot(p, "13-blocks-editor");
await p
  .getByRole("button", { name: /Edit block: Heading/ })
  .first()
  .click()
  .catch(() => {});
await p.waitForTimeout(600);
await shot(p, "14-block-inspector");
await p.context().close();

// 7. HTML mode: create from the HTML starter, add a script, validate
p = await open("#/layouts", { width: 1680, height: 1000 });
await p.getByText("Ready-made themes").waitFor();
await p.getByRole("button", { name: "Use this theme" }).last().click();
await p.getByRole("button", { name: "Create layout" }).click();
await p.getByText("Live preview").waitFor();
await p.getByRole("tab", { name: "HTML & CSS" }).click();
const ta = p.locator("#html-en");
await ta.fill(
  `${await ta.inputValue()}\n<script>alert(1)</script>\n<p onclick="x()" style="color:red">Hello</p>`,
);
await p.getByRole("button", { name: "Validate" }).first().click();
await p.waitForTimeout(800);
await previewReady(p).catch(() => {});
await shot(p, "15-html-validation", { fullPage: true });
await p.getByRole("tab", { name: "Validation & publish" }).click();
await p.waitForTimeout(500);
await shot(p, "16-validation-publish", { fullPage: true });
await p.context().close();

// 8. Audit
p = await open("#/audit");
await p.getByText("room.outflow").first().waitFor();
await shot(p, "17-audit");
await p.context().close();

await browser.close();
stop();
