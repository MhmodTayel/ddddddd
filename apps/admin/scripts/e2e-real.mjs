// End-to-end check of the BUILT console against a REAL admin API (not the mock).
//
//   ADMIN_API_URL=http://localhost:8090 ADMIN_DEV_TOKEN=dev-admin pnpm --filter @flowgate/admin e2e:real
//
// The API must run with ADMIN_AUTH_MODE=dev, an ADMIN_DEV_TOKENS entry holding the admin role for
// ADMIN_DEV_TOKEN, and ADMIN_CORS_ORIGINS including http://localhost:5175. Needs `pnpm infra:up`.
// The console is built here with VITE_ADMIN_API baked in (into dist-e2e, so `dist` is untouched),
// served with `vite preview`, and driven with Playwright. Contract: packages/protocol/src/admin.ts.
//
// Flow: create a room (POST /rooms) -> open it in the console -> PATCH with If-Match "<revision>"
// (stale revision must 409, missing header must 428) -> publish from the console -> open live view.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const adminDir = new URL("..", import.meta.url).pathname;
const API = (process.env.ADMIN_API_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.ADMIN_DEV_TOKEN ?? "";
const PORT = Number(process.env.E2E_PORT ?? 5175);
const BASE = `http://localhost:${PORT}`;
if (!API || !TOKEN) {
  console.error("ADMIN_API_URL and ADMIN_DEV_TOKEN are required");
  process.exit(2);
}

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) throw new Error(`check failed: ${name}`);
};

const outDir = "dist-e2e";
const build = spawnSync(
  "pnpm",
  ["exec", "vite", "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "warn"],
  { cwd: adminDir, stdio: "inherit", env: { ...process.env, VITE_ADMIN_API: API } },
);
if (build.status !== 0) process.exit(build.status ?? 1);

const preview = spawn(
  "pnpm",
  ["exec", "vite", "preview", "--outDir", outDir, "--port", String(PORT), "--strictPort"],
  { cwd: adminDir, stdio: "ignore" },
);
let browser;
const cleanup = () => {
  preview.kill();
  rmSync(`${adminDir}${outDir}`, { recursive: true, force: true });
};
process.on("exit", cleanup);

const api = async (method, path, { body, headers } = {}) => {
  const res = await fetch(`${API}/admin/v1${path}`, {
    // ADMIN_BASE_PATH
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
};

try {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(BASE);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const me = await api("GET", "/me");
  check("API accepts the dev token (GET /me)", me.status === 200, `status ${me.status}`);

  // 1. create a room. Id is unique per run; schedule is in the future so it stays idle/pre.
  const id = `e2e-${randomBytes(4).toString("hex")}`;
  const start = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  const draft = {
    id,
    displayName: { en: `E2E ${id}`, ar: `اختبار ${id}` },
    venue: null,
    mode: "scheduled",
    enabled: true,
    schedule: {
      prequeueStartAt: new Date(start.getTime() - 3600_000).toISOString(),
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 6 * 3600_000).toISOString(),
      timezone: "Africa/Cairo",
    },
    outflowPerMin: 3000,
    tickMs: 1000,
    bucketBurstSec: 10,
    queueNumberValiditySec: 3600,
    maxRedirects: 3,
    itemTtlSec: 900,
    session: { validityMin: 15, mode: "f" },
    admissionTtlSec: 60,
    singleUseAdmission: true,
    identityPolicy: "none",
    pow: { enabled: true, diff: 16 },
    captcha: { mode: "off", siteKey: null },
    failPolicy: "closed",
    targetAllowlist: ["https://tazkarti.com/"],
    afterRedirectUrl: null,
    layoutId: null,
    allowedLayoutIds: [],
    defaultLocale: "ar",
    showUsersAhead: true,
    usersAheadCap: null,
    pollAfterSec: 5,
    noShow: { enabled: true, alpha: 0.3, beta: 0.1 },
    message: null,
    linkedRoomIds: [],
    expectedPeak: null,
    redisInstance: "default",
  };
  const created = await api("POST", "/rooms", { body: draft });
  check(
    "create room (POST /rooms)",
    created.status === 201 || created.status === 200,
    `status ${created.status}`,
  );
  const revision = created.json.revision;
  check("room has an integer revision", Number.isInteger(revision), String(revision));

  // 2. open it in the real console.
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript((tok) => sessionStorage.setItem("flowgate:admin:token", tok), TOKEN);
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(`${BASE}/?lang=en#/rooms`);
  await page.getByText(`E2E ${id}`).first().waitFor({ timeout: 15000 });
  check("console lists the new room (not mock data)", true);

  // 3. PATCH rules: no If-Match -> 428, stale -> 409, right revision -> 200.
  const noMatch = await api("PATCH", `/rooms/${id}`, { body: { outflowPerMin: 3200 } });
  check("PATCH without If-Match is 428", noMatch.status === 428, `status ${noMatch.status}`);
  const stale = await api("PATCH", `/rooms/${id}`, {
    body: { outflowPerMin: 3200 },
    headers: { "if-match": `"${revision + 100}"` },
  });
  check("PATCH with a stale If-Match is 409", stale.status === 409, `status ${stale.status}`);
  const saved = await api("PATCH", `/rooms/${id}`, {
    body: { outflowPerMin: 3200 },
    headers: { "if-match": `"${revision}"` },
  });
  check("PATCH with the current If-Match succeeds", saved.status === 200, `status ${saved.status}`);
  check("revision advanced", saved.json.revision === revision + 1, String(saved.json.revision));

  // 4. editor shows the saved value; publish through the console dialog.
  await page.goto(`${BASE}/?lang=en#/rooms/${id}`);
  await page
    .getByText(/Revision \d+/)
    .first()
    .waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Publish", exact: true }).first().click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 10000 });
  await dialog.getByRole("button", { name: /^Publish/ }).click();
  await page
    .getByText(/published v1/i)
    .first()
    .waitFor({ timeout: 20000 });
  const after = await api("GET", `/rooms/${id}`);
  check(
    "publish through the console",
    after.json.publishedVersion === 1,
    `v${after.json.publishedVersion}`,
  );

  // 5. live view loads, and the state-published banner is NOT shown.
  await page.goto(`${BASE}/?lang=en#/rooms/${id}/live`);
  await page.getByRole("heading", { name: new RegExp(`E2E ${id}`) }).waitFor({ timeout: 15000 });
  const live = await api("GET", `/rooms/${id}/live`);
  check("GET /rooms/:id/live responds", live.status === 200, `status ${live.status}`);
  // The Flow Controller publishes the signed state; this script runs none, so the state is normally
  // absent and the console must warn that the room is failing closed. With a controller running it
  // flips to true and the banner must disappear. Either way the UI must agree with the API.
  const banner = page.getByText(/failing closed|يرفض|unavailable/i);
  if (live.json.statePublished !== true) await banner.first().waitFor({ timeout: 10000 });
  const bannerShown = (await banner.count()) > 0;
  check(
    "fail-closed banner matches statePublished",
    bannerShown === (live.json.statePublished !== true),
    `statePublished=${live.json.statePublished} banner=${bannerShown}`,
  );
  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  console.log(`\nAll ${checks.length} checks passed.`);
} catch (e) {
  console.error(String(e));
  process.exitCode = 1;
} finally {
  await browser?.close();
  cleanup();
}
