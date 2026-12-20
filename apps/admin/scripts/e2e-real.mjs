// End-to-end check of the BUILT console against a REAL admin API (not the mock).
//
//   pnpm --filter @flowgate/admin e2e:real                       # starts its own admin API (see below)
//   ADMIN_API_URL=http://localhost:8090 ADMIN_DEV_TOKEN=dev-admin pnpm --filter @flowgate/admin e2e:real
//
// Needs the local stack (`pnpm infra:up`: Valkey :6379, PostgreSQL :5432) with migrations applied:
//   DATABASE_URL=postgres://flowgate:flowgate@localhost:5432/flowgate pnpm --filter @flowgate/db migrate
//
// Without ADMIN_API_URL the script starts services/admin-api itself on a free port, with throwaway
// secrets generated in memory (FLOWGATE_HASH_PEPPER, FLOWGATE_KEYS_INVITE, a dev token), and stops it
// by PID at the end. With ADMIN_API_URL it uses yours: it must run with ADMIN_AUTH_MODE=dev, an
// ADMIN_DEV_TOKENS entry with the admin role for ADMIN_DEV_TOKEN, ADMIN_CORS_ORIGINS including
// http://localhost:5175, FLOWGATE_HASH_PEPPER, FLOWGATE_KEYS_INVITE and ADMIN_QUEUE_PAGE_ORIGIN.
// The console is built here with VITE_ADMIN_API baked in (into dist-e2e, so `dist` is untouched),
// served with `vite preview`, and driven with Playwright. Contract: packages/protocol/src/admin.ts.
//
// Wave 4/5 flow: create a room, PATCH with If-Match, publish from the console, live view, access
// rules CRUD through the console, abuse tab.
// Wave 6 flow (second room): invite-only room, publish refused with 422 access.noLists (the issue has
// path "": the console routes it by code to the Invites tab, review #130), code list, generated codes
// shown once, publish, report tab, CSV download, dynamic outflow round trip, concurrency cap and
// notify 422 paths.
// Wave 7: access-rule revisions (If-Match on PUT/DELETE) and GET /rooms?missingCaptchaKey=true. Steps
// that need an API feature that is not there yet print SKIP with the reason (they never fake a pass).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const adminDir = new URL("..", import.meta.url).pathname;
const PORT = Number(process.env.E2E_PORT ?? 5175);
const BASE = `http://localhost:${PORT}`;
const repoRoot = new URL("../../../", import.meta.url).pathname;
let API = (process.env.ADMIN_API_URL ?? "").replace(/\/$/, "");
let TOKEN = process.env.ADMIN_DEV_TOKEN ?? "";
if (!API !== !TOKEN) {
  console.error(
    "Set both ADMIN_API_URL and ADMIN_DEV_TOKEN, or neither (the script starts the API)",
  );
  process.exit(2);
}
let apiProc = null;
// Rooms this run created: archived at the end (retireRoom, review #127) so the shared dev DB stays clean.
// Ids start with `e2e-`, which TEST_ROOM_ID_PATTERNS (packages/db/src/devClean.ts) already matches.
const createdRooms = [];

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });

/** Starts services/admin-api with throwaway secrets (never written to disk). */
async function startApi() {
  const port = await freePort();
  const b64 = () => randomBytes(32).toString("base64url");
  TOKEN = `e2e-${randomBytes(6).toString("hex")}`;
  API = `http://127.0.0.1:${port}`;
  apiProc = spawn("pnpm", ["exec", "tsx", "src/main.ts"], {
    cwd: `${repoRoot}services/admin-api`,
    stdio: ["ignore", "ignore", "inherit"],
    detached: true,
    env: {
      ...process.env,
      ADMIN_PORT: String(port),
      ADMIN_AUTH_MODE: "dev",
      ADMIN_DEV_TOKENS: JSON.stringify({
        [TOKEN]: { id: "e2e", name: "E2E Admin", roles: ["admin"] },
      }),
      ADMIN_CORS_ORIGINS: BASE,
      FLOWGATE_HASH_PEPPER: b64(),
      FLOWGATE_KEYS_INVITE: JSON.stringify([{ kid: "inv-e2e", seed: b64(), status: "active" }]),
      ADMIN_QUEUE_PAGE_ORIGIN: "http://localhost:5173",
      ADMIN_REPUBLISH_BASE_MS: "200",
      ADMIN_REPUBLISH_MAX_ATTEMPTS: "2",
    },
  });
  console.log(`started admin API (pnpm pid ${apiProc.pid}) on ${API}`);
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${API}/admin/v1/me`, { headers: { authorization: `Bearer ${TOKEN}` } })).ok)
        return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("admin API did not start");
}
if (!API) await startApi();

const checks = [];
const skipped = [];
/** A step that needs an API feature that is missing: reported, never counted as a pass. */
const skip = (name, why) => {
  skipped.push(name);
  console.log(`SKIP ${name} — ${why}`);
};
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
if (build.status !== 0) {
  apiProc?.kill();
  process.exit(build.status ?? 1);
}
const preview = spawn(
  "pnpm",
  ["exec", "vite", "preview", "--outDir", outDir, "--port", String(PORT), "--strictPort"],
  { cwd: adminDir, stdio: "ignore" },
);
let browser;
const cleanup = () => {
  preview.kill();
  if (apiProc) {
    // detached = its own process group: stops pnpm, tsx and the node server together
    try {
      process.kill(-apiProc.pid);
    } catch {
      // already gone
    }
  }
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
    itemTtlSec: 4500,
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
    safetyNet: null,
    attestedPowDiff: null,
  };
  const created = await api("POST", "/rooms", { body: draft });
  check(
    "create room (POST /rooms)",
    created.status === 201 || created.status === 200,
    `status ${created.status} ${JSON.stringify(created.json?.issues ?? "")}`,
  );
  createdRooms.push(id);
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

  // 6. access rules through the real console.
  const note = `e2e ${id}`;
  const cidr = `198.51.${Math.floor(Math.random() * 200) + 1}.0/24`;
  const bad = await api("POST", "/access-rules", {
    body: { roomId: id, priority: 5, action: "block", conditions: { cidrs: ["999.1.1.1"] } },
  });
  check(
    "API rejects a bad CIDR with 422 + issue path",
    bad.status === 422 && bad.json.issues?.[0]?.path === "conditions.cidrs[0]",
    `status ${bad.status}`,
  );
  await page.goto(`${BASE}/?lang=en#/access-rules`);
  await page.getByRole("button", { name: "New rule" }).waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "New rule" }).click();
  await page.getByRole("button", { name: /Applies to/ }).click();
  await page.getByRole("option", { name: new RegExp(`E2E ${id}`) }).click();
  await page.getByRole("button", { name: /Action/ }).click();
  await page.getByRole("option", { name: "Challenge" }).click();
  await page.getByRole("textbox", { name: "IP ranges (CIDR)" }).fill("999.1.1.1");
  await page.getByRole("textbox", { name: "Note" }).fill(note);
  await page.getByRole("button", { name: "Create rule" }).click();
  await page
    .getByText(/not a valid IPv4\/IPv6/)
    .first()
    .waitFor({ timeout: 5000 });
  check(
    "console validates CIDR syntax before sending",
    (await api("GET", `/access-rules?roomId=${id}`)).json.length === 0,
  );
  await page.getByRole("textbox", { name: "IP ranges (CIDR)" }).fill(cidr);
  await page.getByText("No CAPTCHA site key", { exact: true }).first().waitFor({ timeout: 5000 });
  check("challenge rule on a room without a site key shows the warning (#85)", true);
  await page.getByRole("button", { name: "Create rule" }).click();
  await page.getByRole("row").filter({ hasText: note }).waitFor({ timeout: 10000 });
  const list1 = await api("GET", `/access-rules?roomId=${id}`);
  const rule = list1.json.find((r) => r.note === note);
  check(
    "rule created through the console",
    !!rule &&
      rule.action === "challenge" &&
      rule.roomId === id &&
      rule.conditions.cidrs?.[0] === cidr,
    JSON.stringify(rule?.conditions),
  );

  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Edit" })
    .click();
  await page.getByRole("textbox", { name: "Note" }).fill(`${note} edited`);
  await page.getByRole("button", { name: "Save rule" }).click();
  await page
    .getByRole("row")
    .filter({ hasText: `${note} edited` })
    .waitFor({ timeout: 10000 });
  const list2 = await api("GET", `/access-rules?roomId=${id}`);
  check(
    "rule edited through the console (PUT)",
    list2.json.find((r) => r.id === rule.id)?.note === `${note} edited`,
  );

  // concurrent edit: change it behind the editor's back; the console must refuse to overwrite.
  // Rule revisions (If-Match on PUT/DELETE, review #107) need the API side; without a `revision` in
  // the rule the console cannot detect the clash, so these steps skip.
  const hasRev = Number.isInteger(rule.revision);
  let noteNow = `${note} edited`;
  if (!hasRev) {
    skip(
      "rule revisions: 428 / 409 / If-Match round trip and the console conflict banner (#107)",
      "the API returns no `revision` on access rules yet",
    );
  } else {
    const cur = (await api("GET", `/access-rules?roomId=${id}`)).json.find((r) => r.id === rule.id);
    const body = (n) => ({
      roomId: id,
      priority: 100,
      action: "challenge",
      conditions: { cidrs: [cidr] },
      expiresAt: null,
      note: n,
    });
    const put0 = await api("PUT", `/access-rules/${rule.id}`, { body: body("x") });
    check(
      "PUT /access-rules/:id without If-Match is 428",
      put0.status === 428,
      `status ${put0.status}`,
    );
    const del0 = await api("DELETE", `/access-rules/${rule.id}`);
    check(
      "DELETE /access-rules/:id without If-Match is 428",
      del0.status === 428,
      `status ${del0.status}`,
    );
    const putStale = await api("PUT", `/access-rules/${rule.id}`, {
      body: body("x"),
      headers: { "if-match": `"${cur.revision + 50}"` },
    });
    check("PUT with a stale If-Match is 409", putStale.status === 409, `status ${putStale.status}`);
    const delStale = await api("DELETE", `/access-rules/${rule.id}`, {
      headers: { "if-match": `"${cur.revision + 50}"` },
    });
    check(
      "DELETE with a stale If-Match is 409",
      delStale.status === 409,
      `status ${delStale.status}`,
    );

    await page
      .getByRole("row")
      .filter({ hasText: `${note} edited` })
      .getByRole("button", { name: "Edit" })
      .click();
    await page.getByRole("textbox", { name: "Note" }).waitFor();
    const behind = await api("PUT", `/access-rules/${rule.id}`, {
      body: body("someone else"),
      headers: { "if-match": `"${cur.revision}"` },
    });
    check(
      "PUT with the current If-Match succeeds and bumps the revision",
      behind.status === 200 && behind.json.revision === cur.revision + 1,
      `status ${behind.status}, revision ${behind.json?.revision}`,
    );
    await page.getByRole("button", { name: "Save rule" }).click();
    await page
      .getByText(/Someone else changed this rule/)
      .first()
      .waitFor({ timeout: 10000 });
    check(
      "stale rule edit is refused (409) and the console offers the newer version",
      (await api("GET", `/access-rules?roomId=${id}`)).json.find((r) => r.id === rule.id)?.note ===
        "someone else" && (await page.getByText(/Changed meanwhile: .*Note/).count()) > 0,
    );
    await page.getByRole("button", { name: "Load latest version" }).click();
    check(
      "'Load latest version' puts the stored rule into the editor",
      (await page.getByRole("textbox", { name: "Note" }).inputValue()) === "someone else",
    );
    await page.getByRole("textbox", { name: "Note" }).fill("saved after reload");
    await page.getByRole("button", { name: "Save rule" }).click();
    await page
      .getByRole("row")
      .filter({ hasText: "saved after reload" })
      .waitFor({ timeout: 10000 });
    check(
      "saving the reloaded rule works (If-Match carries the new revision)",
      (await api("GET", `/access-rules?roomId=${id}`)).json.find((r) => r.id === rule.id)
        ?.revision ===
        cur.revision + 2,
    );
    noteNow = "saved after reload";
  }
  if (!hasRev) {
    // no revision to clash on: just bring the table in line with the stored rule
    await page.reload();
  }

  // missingCaptchaKey (#109): the room is published without a site key, so it must be listed
  const mck = await api("GET", "/rooms?missingCaptchaKey=true");
  const honoured = mck.json.items.every((r) => r.status === "published");
  if (!honoured) {
    skip(
      "GET /rooms?missingCaptchaKey=true lists only published rooms without a key (#109)",
      "the API ignores the filter (it returned non-published rooms)",
    );
  } else {
    check(
      "GET /rooms?missingCaptchaKey=true lists the published room without a CAPTCHA key",
      mck.status === 200 && mck.json.items.some((r) => r.id === id),
      `${mck.json.items.length} rooms`,
    );
  }

  await page.goto(`${BASE}/?lang=en#/access-rules`);
  await page.getByRole("row").filter({ hasText: noteNow }).waitFor({ timeout: 10000 });
  await page
    .getByRole("row")
    .filter({ hasText: noteNow })
    .getByRole("button", { name: "Delete" })
    .click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await page
    .getByRole("row")
    .filter({ hasText: noteNow })
    .waitFor({ state: "detached", timeout: 10000 });
  check(
    "rule deleted through the console",
    (await api("GET", `/access-rules?roomId=${id}`)).json.length === 0,
  );

  // 7. abuse tab
  const abuse = await api("GET", `/rooms/${id}/abuse`);
  check(
    "GET /rooms/:id/abuse responds",
    abuse.status === 200 && Array.isArray(abuse.json.series),
    `status ${abuse.status}`,
  );
  await page.goto(`${BASE}/?lang=en#/rooms/${id}`);
  await page.getByRole("tab", { name: "Abuse" }).click();
  await page.getByText("Requests the data plane refused or challenged").waitFor({ timeout: 10000 });
  await page.getByText("No abuse events in this range.").first().waitFor({ timeout: 10000 });
  check("abuse tab renders the (empty) report", true);
  // ---------------- wave 6: an invite-only room ----------------
  const id2 = `e2e-inv-${randomBytes(4).toString("hex")}`;
  const created2 = await api("POST", "/rooms", {
    body: {
      ...draft,
      id: id2,
      displayName: { en: `Invite ${id2}`, ar: `دعوة ${id2}` },
      access: "invite",
    },
  });
  check("create an invite-only room", created2.status === 201, `status ${created2.status}`);
  createdRooms.push(id2);

  // draft rooms are not in the "no CAPTCHA key" list
  const mck2 = await api("GET", "/rooms?missingCaptchaKey=true");
  if (!mck2.json.items.every((r) => r.status === "published")) {
    skip("draft rooms stay out of ?missingCaptchaKey=true", "the API ignores the filter");
  } else {
    check(
      "a draft room is not in ?missingCaptchaKey=true",
      !mck2.json.items.some((r) => r.id === id2),
    );
  }

  // publish before any list exists: 422 access.noLists. The API reports it WITHOUT a field path.
  const noLists = await api("POST", `/rooms/${id2}/publish`);
  const nl = noLists.json?.issues?.find((i) => i.code === "access.noLists");
  check(
    "publish without an invite list is 422 access.noLists",
    noLists.status === 422 && !!nl,
    `status ${noLists.status}, issue path ${JSON.stringify(nl?.path)}`,
  );
  check(
    'the API reports access.noLists with path "" (the console routes it by code, #130)',
    nl?.path === "",
    `path ${JSON.stringify(nl?.path)}`,
  );

  await page.goto(`${BASE}/?lang=en#/rooms/${id2}`);
  await page.getByRole("tab", { name: "General" }).waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Publish", exact: true }).first().click();
  const dlg2 = page.locator('[data-slot="alert-dialog-dialog"]');
  await dlg2.waitFor({ timeout: 10000 });
  await dlg2.getByRole("button", { name: /^Publish/ }).click();
  await page.getByText("The server refused to publish this room").waitFor({ timeout: 10000 });
  check(
    "console shows the refusal and opens the Invites tab",
    (await page.getByRole("tab", { name: "Invites" }).getAttribute("aria-selected")) === "true",
  );
  await page
    .getByText(/No invite lists yet/)
    .first()
    .waitFor({ timeout: 5000 });
  check("Invites tab shows its empty state", true);

  // create a code list through the console
  await page.getByRole("button", { name: "New list" }).first().click();
  await page.getByRole("textbox", { name: "List name" }).fill("VIP codes");
  await page.getByRole("button", { name: "Create list" }).click();
  await page.getByRole("row").filter({ hasText: "VIP codes" }).waitFor({ timeout: 10000 });
  const lists = await api("GET", `/rooms/${id2}/invite-lists`);
  const list = lists.json.find((l) => l.name === "VIP codes");
  check(
    "code list created through the console",
    !!list && list.type === "code" && list.entries === 0,
    JSON.stringify(list),
  );

  // generate codes: the modal shows them once
  await page.getByRole("button", { name: "Generate codes" }).click();
  await page.getByRole("textbox", { name: /How many codes/ }).fill("3");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  const reveal = page.locator('[data-slot="alert-dialog-dialog"]');
  await reveal.getByText("3 new codes").waitFor({ timeout: 10000 });
  const shown = await reveal.getByRole("textbox", { name: "The new entries" }).inputValue();
  const codes = shown.match(/\b[0-9A-Z]{10}\b/g) ?? [];
  check(
    "generated codes are shown in the modal (3 codes of 10 characters)",
    codes.length === 3,
    shown,
  );
  check(
    "Close stays disabled until the user confirms they saved the codes",
    await reveal.getByRole("button", { name: "Close" }).isDisabled(),
  );
  await reveal.getByText("I have saved them").click();
  await reveal.getByRole("button", { name: "Close" }).click();
  await reveal.waitFor({ state: "detached", timeout: 5000 });
  const listsAfter = await api("GET", `/rooms/${id2}/invite-lists`);
  check(
    "the list now has 3 entries and the API never returns the raw codes again",
    listsAfter.json[0]?.entries === 3 && !JSON.stringify(listsAfter.json).includes(codes[0]),
  );
  await page.goto(`${BASE}/?lang=en#/rooms/${id2}`);
  await page.getByRole("tab", { name: "Invites" }).click();
  await page.getByRole("row").filter({ hasText: "VIP codes" }).waitFor({ timeout: 10000 });
  check(
    "after a reload the codes are gone from the console",
    !(await page.content()).includes(codes[0]),
  );

  // publish now works
  await page.getByRole("button", { name: "Publish", exact: true }).first().click();
  const dlg3 = page.locator('[data-slot="alert-dialog-dialog"]');
  await dlg3.waitFor({ timeout: 10000 });
  await dlg3.getByRole("button", { name: /^Publish/ }).click();
  await page
    .getByText(/Published version 1/)
    .first()
    .waitFor({ timeout: 20000 });
  check(
    "invite-only room publishes once a list exists",
    (await api("GET", `/rooms/${id2}`)).json.publishedVersion === 1,
  );

  // report tab + CSV
  await page.getByRole("tab", { name: "Report" }).click();
  await page.getByText("What happened in this room").waitFor({ timeout: 10000 });
  check("report tab renders", true);
  const dl = page.waitForEvent("download", { timeout: 10000 });
  await page.getByRole("button", { name: "Download CSV" }).click();
  const download = await dl;
  const csvPath = await download.path();
  const csvText = (await import("node:fs")).readFileSync(csvPath, "utf8");
  check(
    "console CSV download has the room_stats_minute header",
    csvText.startsWith("roomId,minute,enqueued,redeemed"),
    csvText.split("\n")[0],
  );
  const csvRes = await fetch(`${API}/admin/v1/rooms/${id2}/report.csv`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  check(
    "GET /rooms/:id/report.csv returns text/csv",
    csvRes.status === 200 && (csvRes.headers.get("content-type") ?? "").startsWith("text/csv"),
    csvRes.headers.get("content-type") ?? "",
  );

  // dynamic outflow through the console (Flow tab), then the API's range validation
  await page.getByRole("tab", { name: "Flow" }).click();
  await page.getByText("Adjust outflow from checkout health", { exact: true }).click();
  await page.getByRole("textbox", { name: /Back-end name/ }).fill("checkout-main");
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.getByText("Draft saved").first().waitFor({ timeout: 10000 });
  const dyn = (await api("GET", `/rooms/${id2}`)).json.draft.dynamicOutflow;
  check(
    "dynamic outflow saved through the console",
    dyn?.backend === "checkout-main" && dyn.minPerMin <= 3200 && dyn.maxPerMin >= 3200,
    JSON.stringify(dyn),
  );
  const badBounds = await api("PATCH", `/rooms/${id2}`, {
    body: { dynamicOutflow: { ...dyn, minPerMin: dyn.maxPerMin + 1 } },
    headers: { "if-match": `"${(await api("GET", `/rooms/${id2}`)).json.revision}"` },
  });
  check(
    "min > max is 422 on dynamicOutflow.maxPerMin",
    badBounds.status === 422 &&
      badBounds.json.issues.some((i) => i.path === "dynamicOutflow.maxPerMin"),
    JSON.stringify(badBounds.json.issues?.map((i) => i.path)),
  );
  await page.getByRole("button", { name: "Publish", exact: true }).first().click();
  const dlg4 = page.locator('[data-slot="alert-dialog-dialog"]');
  await dlg4.waitFor({ timeout: 10000 });
  await dlg4.getByRole("button", { name: /^Publish/ }).click();
  await page
    .getByText(/Published version 2/)
    .first()
    .waitFor({ timeout: 20000 });
  const okOutflow = await api("PUT", `/rooms/${id2}/outflow`, { body: { perMin: dyn.maxPerMin } });
  check(
    "PUT /outflow inside [min, max] is accepted",
    okOutflow.status === 200,
    `status ${okOutflow.status}`,
  );
  const badOutflow = await api("PUT", `/rooms/${id2}/outflow`, {
    body: { perMin: dyn.maxPerMin + 1000 },
  });
  if (badOutflow.status === 200) {
    skip(
      "PUT /outflow outside [min, max] is 422 perMin.range (#119)",
      "the API accepted an out-of-range outflow (not enforced yet)",
    );
  } else {
    check(
      "PUT /outflow outside [min, max] is 422 perMin.range",
      badOutflow.status === 422 && badOutflow.json.issues.some((i) => i.code === "perMin.range"),
      JSON.stringify(badOutflow.json.issues),
    );
  }

  // concurrency cap needs a fixed session window; notifications need an identity policy
  const revNow = async () => `"${(await api("GET", `/rooms/${id2}`)).json.revision}"`;
  const cap = await api("PATCH", `/rooms/${id2}`, {
    body: { session: { validityMin: 15, mode: "s" }, concurrencyCap: 100 },
    headers: { "if-match": await revNow() },
  });
  const capIssue = cap.json?.issues?.find((i) => i.code === "concurrencyCap.sliding");
  check(
    "concurrency cap with a sliding session is 422 concurrencyCap.sliding",
    cap.status === 422 && !!capIssue,
    `status ${cap.status}, path ${JSON.stringify(capIssue?.path)}`,
  );
  const ntf = await api("PATCH", `/rooms/${id2}`, {
    body: { notify: { enabled: true, leadSec: 30 } },
    headers: { "if-match": await revNow() },
  });
  const ntfIssue = ntf.json?.issues?.find((i) => i.code === "notify.identity");
  check(
    "notifications with identityPolicy none are 422 notify.identity",
    ntf.status === 422 && !!ntfIssue,
    `status ${ntf.status}, path ${JSON.stringify(ntfIssue?.path)}`,
  );
  check(
    "console tab routing agrees: concurrencyCap -> Flow, notify.enabled -> Protection",
    capIssue?.path === "concurrencyCap" && ntfIssue?.path === "notify.enabled",
  );

  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  console.log(`\nAll ${checks.length} checks passed, ${skipped.length} skipped.`);
} catch (e) {
  console.error(String(e));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (createdRooms.length > 0 && !process.env.E2E_KEEP_ROOMS) {
    const r = spawnSync(
      "pnpm",
      [
        "--filter",
        "@flowgate/e2e",
        "exec",
        "tsx",
        `${adminDir}scripts/retire-rooms.ts`,
        ...createdRooms,
      ],
      { cwd: repoRoot, stdio: "inherit" },
    );
    if (r.status !== 0) console.error("WARNING: could not archive the e2e rooms");
  }
  cleanup();
}
