/**
 * FlowGate e2e: web login hand-off (wave 7, review #112). A room with `identityPolicy = "required"`
 * and the real queue page in Chromium:
 *   - the page opens with `#idt=<token>` signed by the stack's integration key → the fragment is
 *     removed from `location.href`, challenge and enqueue carry `x-flowgate-identity`, enqueue → 201;
 *   - a second visitor context with a fresh hand-off for the same user gets the same place (idh dedupe);
 *   - no hand-off, a tampered one and one for another room all end in the same ROOM_REQUIRES_LOGIN screen;
 *   - `flowgate_identity_total` counts handoff / none / invalid.
 */
import { createRequire } from "node:module";
import { makePool, migrate } from "@flowgate/db";
import { IDENTITY_HANDOFF_FRAGMENT } from "@flowgate/protocol";
import { signIdentityHandoff } from "@flowgate/protocol/node";
import { Redis } from "ioredis";
import type { Browser, Page, Response } from "playwright";
import { check, createAndPublishRoom, createStack, retireRoom, serveQueuePage } from "./stack.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as typeof import("playwright");

// Ports: fronts 18xxx, controllers 19xxx, queue page 41xx (smoke 18080, browser 18081/4180, invite 18090).
const FRONT_PORT = 18095;
const QUEUE_PORT = 4185;
const QUEUE = `http://localhost:${QUEUE_PORT}`;
const TARGET = "http://localhost:4186/book/done";
const rid = `ho-${Date.now().toString(36)}`;
const IID = "tz-web";

const stack = createStack({
  frontPort: FRONT_PORT,
  controllerPort: 19120,
  corsOrigins: [QUEUE],
});
const pool = makePool(stack.env.DATABASE_URL as string);
const redis = new Redis(stack.env.REDIS_URL as string);

let step = 0;
const ok = (msg: string) => console.log(`  ✔ ${++step}. ${msg}`);

const key = stack.integrationKeys.find((k) => k.status === "active");
check(key, "stack has an active integration key");

/** What the Tazkarti connector appends to the queue URL (connector-core does the same). */
function fragment(forRid: string, sub: string, secret = key?.secret as string): string {
  const now = Math.floor(Date.now() / 1000);
  const token = signIdentityHandoff({
    iid: IID,
    kid: (key as { kid: string }).kid,
    secret,
    claims: { v: 1, rid: forRid, sub, iat: now, exp: now + 300 },
  });
  return `#${IDENTITY_HANDOFF_FRAGMENT}=${token}`;
}
const queueUrl = (hash = "") =>
  `${QUEUE}/r/${rid}?target=${encodeURIComponent(TARGET)}&lang=en${hash}`;

/** Evaluates a browser-side expression (this package has no DOM typings). */
const js = <T>(page: Page, expression: string) => page.evaluate(expression) as Promise<T>;

interface Visit {
  page: Page;
  enqueue: Response;
  identityHeaders: Array<string | undefined>;
}

/** Opens the queue page in a fresh browser context (own localStorage/sessionStorage) and waits for the enqueue call. */
async function visit(browser: Browser, hash: string): Promise<Visit> {
  const page = await (
    await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-US" })
  ).newPage();
  const identityHeaders: Array<string | undefined> = [];
  page.on("request", (r) => {
    if (r.url().includes(`/v1/rooms/${rid}/`) && r.method() === "POST") {
      identityHeaders.push(r.headers()["x-flowgate-identity"]);
    }
  });
  const enq = page.waitForResponse(
    (r) => r.url().includes(`/v1/rooms/${rid}/enqueue`) && r.request().method() === "POST",
    { timeout: 30_000 },
  );
  await page.goto(queueUrl(hash));
  return { page, enqueue: await enq, identityHeaders };
}

async function metric(source: string): Promise<number> {
  const text = await (await fetch(`http://localhost:${FRONT_PORT + 2000}/metrics`)).text();
  const m = new RegExp(`flowgate_identity_total\\{source="${source}"\\} (\\d+)`).exec(text);
  return m ? Number(m[1]) : 0;
}

async function expectLoginRequired(browser: Browser, label: string, hash: string) {
  const v = await visit(browser, hash);
  const body = (await v.enqueue.json()) as { code?: string; message?: string };
  check(
    v.enqueue.status() === 403 && body.code === "ROOM_REQUIRES_LOGIN",
    `${label}: ${v.enqueue.status()} ${JSON.stringify(body)}`,
  );
  await v.page.waitForSelector('[data-error-code="ROOM_REQUIRES_LOGIN"]', { timeout: 10_000 });
  const text = await v.page.locator("body").innerText();
  check(/log in/i.test(text), `${label}: the page asks the visitor to log in`);
  check(!/idt=/.test(v.page.url()), `${label}: no fragment left in the URL`);
  await v.page.context().close();
  return body;
}

async function main(): Promise<void> {
  console.log(`FlowGate web login hand-off e2e — room ${rid}`);
  await migrate(pool);
  await createAndPublishRoom(pool, redis, {
    rid,
    t0: new Date(Date.now() + 120_000), // everyone stays in the pre-queue: only joining is tested
    targetAllowlist: ["http://localhost:4186/book/"],
    powDiff: 4,
    tickMs: 500,
    identityPolicy: "required",
  });
  await stack.start();
  const page = await serveQueuePage(stack, QUEUE_PORT);
  ok(
    `room with identityPolicy=required published; Front API, controller and queue page (${QUEUE}) up`,
  );

  const info = (await (await fetch(`${stack.front}/v1/rooms/${rid}/info`)).json()) as {
    identityPolicy?: string;
  };
  check(info.identityPolicy === "required", `RoomInfo.identityPolicy: ${JSON.stringify(info)}`);

  const browser = await chromium.launch();
  try {
    // 1. A visitor arriving with a hand-off.
    const user = "tazkarti-user-4711";
    const a = await visit(browser, fragment(rid, user));
    check(
      a.enqueue.status() === 201,
      `hand-off enqueue ${a.enqueue.status()} ${await a.enqueue.text()}`,
    );
    const first = (await a.enqueue.json()) as { qid: string; existing?: boolean };
    check(
      a.identityHeaders.length >= 2 && a.identityHeaders.every((h) => h?.startsWith(`${IID}.`)),
      `challenge and enqueue carry x-flowgate-identity: ${JSON.stringify(a.identityHeaders)}`,
    );
    await a.page.waitForSelector('[data-state="prequeue"]', { timeout: 15_000 });
    ok(
      "hand-off visitor: challenge and enqueue send x-flowgate-identity; enqueue → 201, pre-queue shown",
    );

    const href = await js<string>(a.page, "location.href");
    const hash = await js<string>(a.page, "location.hash");
    check(!href.includes("idt=") && hash === "", `fragment removed from the address bar: ${href}`);
    const stored = await js<string | null>(a.page, `sessionStorage.getItem("flowgate:idt:${rid}")`);
    check(stored?.startsWith(`${IID}.`), "token kept in sessionStorage for this room");
    check(
      (
        await js<string[]>(a.page, 'performance.getEntriesByType("resource").map((e) => e.name)')
      ).every((n) => !n.includes("idt=")),
      "the token never appears in a request URL",
    );
    ok("location.href has no fragment; token only in sessionStorage / x-flowgate-identity");

    // 2. Same user, another browser context with a fresh hand-off: the same place.
    const b = await visit(browser, fragment(rid, user));
    const second = (await b.enqueue.json()) as { qid: string; existing?: boolean };
    check(
      b.enqueue.status() === 200 && second.existing === true && second.qid === first.qid,
      `second context: ${b.enqueue.status()} ${JSON.stringify(second)} vs ${first.qid}`,
    );
    await b.page.waitForSelector('[data-state="prequeue"]', { timeout: 15_000 });
    ok(`same user, second context → 200 existing, same place (qid ${first.qid.slice(0, 6)}…)`);

    // 3. A different user gets their own place.
    const c = await visit(browser, fragment(rid, "tazkarti-user-0001"));
    const third = (await c.enqueue.json()) as { qid: string };
    check(c.enqueue.status() === 201 && third.qid !== first.qid, "another user → own place");
    ok("another user → 201, a different place");

    // 4. Reload keeps working without a fragment (ticket + session token restored).
    await a.page.reload();
    await a.page.waitForSelector('[data-state="prequeue"]', { timeout: 15_000 });
    check(
      !(await js<string>(a.page, "location.href")).includes("idt="),
      "no fragment after reload",
    );
    ok("reload without a fragment restores the pre-queue screen");

    // 5. No hand-off, tampered, wrong room, wrong key: one and the same answer.
    const good = fragment(rid, user);
    const answers = [
      await expectLoginRequired(browser, "no hand-off", ""),
      await expectLoginRequired(browser, "tampered token", `${good.slice(0, -4)}AAAA`),
      await expectLoginRequired(browser, "token for another room", fragment("other-room", user)),
      await expectLoginRequired(
        browser,
        "token signed with an unknown key",
        fragment(rid, user, Buffer.alloc(32, 7).toString("base64url")),
      ),
    ];
    check(
      new Set(answers.map((x) => JSON.stringify(x))).size === 1,
      `all rejected hand-offs answer identically: ${JSON.stringify(answers)}`,
    );
    ok(
      "no / tampered / other-room / unknown-key hand-off → identical 403 ROOM_REQUIRES_LOGIN screen",
    );

    // 6. Metrics.
    const [handoff, none, invalid] = await Promise.all([
      metric("handoff"),
      metric("none"),
      metric("invalid"),
    ]);
    check(
      handoff === 3 && none === 1 && invalid === 3,
      `identity metrics: ${handoff}/${none}/${invalid}`,
    );
    ok(`flowgate_identity_total: handoff=${handoff}, none=${none}, invalid=${invalid}`);
  } finally {
    await browser.close();
    page.stop();
  }
  console.log(`\nAll ${step} steps passed.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    stack.stop();
    await retireRoom(pool, redis, rid);
    await pool.end().catch(() => {});
    redis.disconnect();
    setTimeout(() => process.exit(), 500).unref();
  });
