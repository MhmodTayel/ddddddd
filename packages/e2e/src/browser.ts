/**
 * FlowGate browser e2e (finding #45): drives the real queue page in Chromium (Playwright) against the
 * real Front API and Flow Controller on the local stack. Asserts the PoW Web Worker solves the
 * challenge, the pre-queue and waiting screens, the "your turn" screen, and that "Continue" navigates
 * to the target with `flowgate_token`. Screenshots go to `packages/e2e/screenshots/`.
 */
import { execSync, spawn } from "node:child_process";
import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { makePool, migrate } from "@flowgate/db";
import { solvePow } from "@flowgate/protocol";
import { verifyAdmission } from "@flowgate/protocol/node";
import { Redis } from "ioredis";
import type { Page } from "playwright";
import {
  check,
  createAndPublishRoom,
  createStack,
  publishIntegrationFor,
  ROOT,
  retireRoom,
  sleep,
} from "./stack.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as typeof import("playwright");

const QUEUE_PORT = 4180;
const TARGET_PORT = 4181;
const QUEUE = `http://localhost:${QUEUE_PORT}`;
const TARGET_BASE = `http://localhost:${TARGET_PORT}`;
const TARGET = `${TARGET_BASE}/book/done`;
const SHOTS = resolve(ROOT, "packages/e2e/screenshots");
const rid = `br-${Date.now().toString(36)}`;

const stack = createStack({
  frontPort: 18081,
  controllerPort: 19101,
  corsOrigins: [QUEUE],
});
const pool = makePool(stack.env.DATABASE_URL as string);
const redis = new Redis(stack.env.REDIS_URL as string);

let step = 0;
const ok = (msg: string) => console.log(`  ✔ ${++step}. ${msg}`);

/** The target site: records every request URL so the test can read `flowgate_token`. */
const visits: URL[] = [];
const targetServer = createServer((req, res) => {
  visits.push(new URL(req.url ?? "/", TARGET_BASE));
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end("<!doctype html><title>Target</title><h1>Tazkarti booking (target site)</h1>");
});

let previewProc: ReturnType<typeof spawn> | null = null;
async function buildAndServeQueuePage(): Promise<void> {
  execSync("pnpm --filter @flowgate/queue-page build", {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, VITE_FRONT_API_URL: stack.front },
  });
  // Production nginx writes /config.json from env (#67); serve one too, so that path is exercised.
  writeFileSync(
    resolve(ROOT, "apps/queue-page/dist/config.json"),
    JSON.stringify({ frontApiUrl: stack.front }),
  );
  previewProc = spawn(
    "pnpm",
    ["exec", "vite", "preview", "--port", String(QUEUE_PORT), "--strictPort"],
    { cwd: resolve(ROOT, "apps/queue-page"), stdio: "ignore", detached: true },
  );
  for (let i = 0; ; i++) {
    const r = await fetch(QUEUE).catch(() => null);
    if (r?.ok) return;
    check(i < 100, "vite preview did not start");
    await sleep(200);
  }
}

/** Joins the pre-queue over HTTP so the browser visitor has people ahead after T0. */
async function joinOthers(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const c = (await (
      await fetch(`${stack.front}/v1/rooms/${rid}/challenge`, { method: "POST" })
    ).json()) as { challenge: string };
    const claims = JSON.parse(Buffer.from(c.challenge.split(".")[1] ?? "", "base64url").toString());
    const res = await fetch(`${stack.front}/v1/rooms/${rid}/enqueue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        challenge: c.challenge,
        solution: solvePow(claims.nonce, claims.diff),
        target: TARGET,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    check(res.status === 201, `other visitor enqueue ${res.status}`);
  }
}

/** Screenshot after the enter animation (CSS-only fade/slide) has settled. */
const shot = async (page: Page, name: string) => {
  await sleep(900);
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: true });
};

async function main(): Promise<void> {
  console.log(`FlowGate browser e2e — room ${rid}`);
  mkdirSync(SHOTS, { recursive: true });
  await migrate(pool);
  await new Promise<void>((r) => targetServer.listen(TARGET_PORT, r));
  await buildAndServeQueuePage();
  ok(`queue page built (VITE_FRONT_API_URL=${stack.front}) and served by vite preview on ${QUEUE}`);

  // T0 in 25 s: 120 places/min with a 2 s burst, so the visitor waits behind part of 40 others.
  const t0 = new Date(Date.now() + 25_000);
  await createAndPublishRoom(pool, redis, {
    rid,
    t0,
    targetAllowlist: [`${TARGET_BASE}/book/`],
    displayNameEn: "Browser e2e final",
    displayNameAr: "نهائي المتصفح",
    powDiff: 6,
    tickMs: 500,
    outflowPerMin: 120,
    burstSec: 2,
    pollAfterSec: 2,
  });
  await publishIntegrationFor(pool, stack, rid, QUEUE, "/book/");
  await stack.start();
  ok("Front API (CORS: queue page origin) and Flow Controller started; room published");
  await joinOthers(40);
  ok("40 other visitors joined the pre-queue over HTTP");

  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-US" })
    ).newPage();
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
    });
    page.on("response", (r) => {
      if (r.status() >= 400) console.log(`  (http ${r.status()} ${r.url()})`);
    });
    page.on("requestfailed", (r) => {
      // Polls the page aborts itself (AbortController on state change / unmount) are not failures.
      if (r.failure()?.errorText !== "net::ERR_ABORTED") {
        errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`);
      }
    });
    let workerUrl: string | null = null;
    page.on("worker", (w) => {
      workerUrl = w.url();
    });
    const enqueueResponse = page.waitForResponse(
      (r) => r.url().includes(`/v1/rooms/${rid}/enqueue`) && r.request().method() === "POST",
      { timeout: 30_000 },
    );

    await page.goto(`${QUEUE}/r/${rid}?target=${encodeURIComponent(TARGET)}&lang=en`);
    const enq = await enqueueResponse;
    check(enq.status() === 201, `enqueue from the browser: ${enq.status()} ${await enq.text()}`);
    check(workerUrl, "the PoW Web Worker was started");
    ok(
      `PoW Web Worker (${(workerUrl as string).split("/").pop()}) solved the challenge; enqueue → 201`,
    );

    await page.waitForSelector('[data-state="prequeue"]', { timeout: 15_000 });
    await shot(page, "01-prequeue");
    ok("pre-queue screen shown (ticket held, position hidden until T0)");

    await page.waitForSelector('[data-state="waiting"]', { timeout: 60_000 });
    await page.waitForFunction(
      "/\\d+\\s+(people|person) ahead of you/.test(document.body.innerText)",
      null,
      {
        timeout: 15_000,
      },
    );
    const ahead = (await page.locator("body").innerText()).match(/(\d+)\s+(?:people|person) ahead/);
    await shot(page, "02-waiting");
    ok(`T0 passed: waiting screen shows ${ahead?.[1] ?? "?"} people ahead`);

    await page.waitForSelector('[data-state="your_turn"]', { timeout: 90_000 });
    await shot(page, "03-your-turn");
    ok("your-turn screen shown");

    const nav = page.waitForURL(`${TARGET_BASE}/**`, { timeout: 15_000 });
    await page.getByRole("button", { name: /continue to booking/i }).click();
    await nav.catch(async (e) => {
      await shot(page, "99-click-failed");
      console.log("URL after click:", page.url(), errors.join(" | "));
      throw e;
    });
    await shot(page, "04-target");
    const url = new URL(page.url());
    const token = url.searchParams.get("flowgate_token");
    check(
      url.pathname === "/book/done" && token,
      `navigated to the target with a token: ${page.url()}`,
    );
    const recorded = visits.find((v) => v.searchParams.get("flowgate_token") === token);
    check(recorded, "the target server received the token");

    const jwks = (await (await fetch(`${stack.front}/.well-known/flowgate-jwks.json`)).json()) as {
      keys: { kid: string }[];
    };
    const keys = new Map<string, KeyObject>(
      jwks.keys.map((k) => [k.kid, createPublicKey({ key: k as never, format: "jwk" })]),
    );
    const adm = verifyAdmission(token, { keys });
    check(adm.rid === rid && adm.tgt === TARGET, "admission token claims");
    ok(
      `Continue navigated to the target with flowgate_token (verified: rid=${adm.rid}, rt=${adm.rt})`,
    );

    const bad = errors.filter((e) => !/favicon/i.test(e));
    check(bad.length === 0, `no browser errors, got:\n${bad.join("\n")}`);
    ok("no console errors, page errors or failed requests");
  } catch (e) {
    // Leave evidence for debugging: the last screen, its text and the browser-side errors.
    for (const page of browser.contexts().flatMap((c) => c.pages())) {
      await shot(page, "99-failure").catch(() => {});
      console.log("URL:", page.url());
      console.log(
        "TEXT:",
        (
          await page
            .locator("body")
            .innerText()
            .catch(() => "")
        ).slice(0, 500),
      );
    }
    console.log("BROWSER ERRORS:", errors.join("\n"));
    throw e;
  } finally {
    await browser.close();
  }
  console.log(`\nAll ${step} steps passed. Screenshots: ${SHOTS}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    stack.stop();
    // `pnpm exec` forks vite: kill the whole process group.
    if (previewProc?.pid) process.kill(-previewProc.pid, "SIGTERM");
    targetServer.close();
    await retireRoom(pool, redis, rid);
    await pool.end().catch(() => {});
    redis.disconnect();
    setTimeout(() => process.exit(), 500).unref();
  });
