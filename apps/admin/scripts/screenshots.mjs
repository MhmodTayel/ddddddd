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

async function open(hash, { dark = false, width = 1440, height = 900, lang = "en" } = {}) {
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
  await page.goto(`${base}&lang=${lang}&theme=${dark ? "dark" : "light"}${hash}`);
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
await p.getByText("AR · RTL", { exact: true }).click();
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

// ---------- wave 4: Arabic (RTL) and the new screens ----------
const S = {
  en: {
    tabAdvanced: "Advanced",
    tabFlow: "Flow",
    tick: "Controller tick (ms)",
    outflow: "Outflow (visitors / minute)",
    save: "Save draft",
    publish: "Publish",
    newInt: "New integration",
    intFields: ["Integration ID", "Name", "HMAC key id (kid)", "Queue page base URL"],
    createInt: "Create integration",
    qid: "Queue ID",
    lookup: "Look up",
    cancelTicket: "Cancel ticket",
    reason: "Reason (required)",
    waiting: "Waiting now",
    instance: "Valkey instance",
    rotate: "Rotate read key",
    ready: "Ready-made themes",
  },
  ar: {
    tabAdvanced: "متقدم",
    tabFlow: "التدفق",
    tick: "دورة المتحكّم (مللي ثانية)",
    outflow: "معدل الدخول (زائر / دقيقة)",
    save: "حفظ المسودة",
    publish: "نشر",
    newInt: "تكامل جديد",
    intFields: ["معرّف التكامل", "الاسم", "معرّف مفتاح HMAC (kid)", "الرابط الأساسي لصفحة الطابور"],
    createInt: "إنشاء التكامل",
    qid: "معرّف الطابور",
    lookup: "بحث",
    cancelTicket: "إلغاء التذكرة",
    reason: "السبب (إلزامي)",
    waiting: "في الانتظار الآن",
    instance: "مثيل Valkey",
    rotate: "تدوير مفتاح القراءة",
    ready: "سمات جاهزة",
  },
};

// Arabic: rooms list, live room (light + dark drawer), theme editor
p = await open("#/rooms", { lang: "ar" });
await p.getByText("مصر ضد المغرب").first().waitFor();
await shot(p, "18-ar-rooms-list");
await p.context().close();

p = await open("#/rooms/egypt-morocco/live", { lang: "ar" });
await p.getByText(S.ar.waiting).waitFor();
await p.waitForTimeout(1500);
await shot(p, "19-ar-live-room", { fullPage: true });
await p.getByRole("button", { name: "بثّ رسالة" }).click();
await p.waitForTimeout(500);
await shot(p, "20-ar-broadcast-drawer");
await p.context().close();

p = await open("#/layouts/layout-derby-night", { width: 1680, height: 1000, lang: "ar" });
await p.getByText("معاينة مباشرة").waitFor();
await previewReady(p);
await shot(p, "21-ar-theme-editor");
await p.context().close();

for (const lang of ["en", "ar"]) {
  const L = S[lang];
  // Integrations: list, editor (rules builder), created-key dialog
  p = await open("#/integrations", { lang });
  await p.getByText("tazkarti-web").first().waitFor();
  await shot(p, `22-integrations-list-${lang}`);
  await p.getByRole("button", { name: L.newInt }).click();
  const [idF, nameF, kidF, urlF] = L.intFields;
  await p.getByRole("textbox", { name: idF }).fill("partner-x");
  await p.getByRole("textbox", { name: nameF }).fill("Partner X");
  await p.getByRole("textbox", { name: kidF }).fill("partner-x-2026-01");
  await p.getByRole("textbox", { name: urlF }).fill("https://queue.partner.example");
  await shot(p, `23-integration-create-${lang}`);
  await p.getByRole("button", { name: L.createInt }).click();
  await p.locator("input[readonly]").waitFor();
  await p.waitForTimeout(400);
  await shot(p, `24-integration-created-key-${lang}`);
  await p.context().close();

  p = await open("#/integrations/tazkarti-web", { lang });
  await p.locator("ol li").first().waitFor();
  await p.waitForTimeout(500);
  await shot(p, `25-integration-editor-${lang}`, { fullPage: true });
  await p.context().close();

  // Visitor support: lookup card, cancel dialog
  p = await open("#/rooms/egypt-morocco/live", { lang });
  await p.getByText(L.waiting).waitFor();
  await p.getByRole("textbox", { name: L.qid }).fill("q-7f3a91c2d0");
  await p.getByRole("button", { name: L.lookup, exact: true }).click();
  await p.locator("dl").first().waitFor();
  await p.waitForTimeout(400);
  await p.locator("dl").first().scrollIntoViewIfNeeded();
  await shot(p, `26-visitor-lookup-${lang}`);
  await p.getByRole("button", { name: L.cancelTicket }).click();
  await p.getByRole("textbox", { name: L.reason }).fill("Duplicate ticket, support case 1234");
  await p.waitForTimeout(400);
  await shot(p, `27-visitor-cancel-dialog-${lang}`);
  await p.context().close();

  // Room editor: Valkey instance select (free) and locked (live room)
  p = await open("#/rooms/jazz-night", { lang });
  await p.getByRole("tab", { name: L.tabAdvanced }).click();
  await p.getByText(L.instance).first().waitFor();
  await p.getByRole("button", { name: new RegExp(L.instance) }).click();
  await p.waitForTimeout(500);
  await shot(p, `28-room-instance-select-${lang}`);
  await p.context().close();
  p = await open("#/rooms/egypt-morocco", { lang });
  await p.getByRole("tab", { name: L.tabAdvanced }).click();
  await p.getByText(L.instance).first().waitFor();
  await p.waitForTimeout(400);
  await shot(p, `29-room-instance-locked-${lang}`);
  await p.context().close();

  // Publish dialog with a field-level diff against the published draft
  p = await open("#/rooms/egypt-morocco", { lang });
  await p.getByRole("tab", { name: L.tabFlow }).click();
  await p.waitForTimeout(200);
  const o = p.getByRole("textbox", { name: L.outflow });
  await o.fill("7500");
  await o.press("Enter");
  const tk = p.getByRole("textbox", { name: L.tick });
  await tk.fill("500");
  await tk.press("Enter");
  await p.getByRole("button", { name: L.save }).click();
  await p.waitForTimeout(600);
  await p.getByRole("button", { name: L.publish, exact: true }).click();
  await p.waitForTimeout(500);
  await shot(p, `30-publish-diff-${lang}`);
  await p.context().close();

  // statePublished = false banner
  p = await open("#/rooms/cup-final/live", { lang });
  await p.getByRole("alert").first().waitFor();
  await p.waitForTimeout(800);
  await shot(p, `31-state-unpublished-banner-${lang}`);
  await p.context().close();
}

// ---------- wave 5: access rules, abuse analytics, safety net, attested PoW ----------
const W5 = {
  en: {
    newRule: "New rule",
    edit: "Edit",
    cidrs: "IP ranges (CIDR)",
    create: "Create rule",
    del: "Delete",
    tabAbuse: "Abuse",
    tabProtection: "Protection",
    tabGeneral: "General",
    h6: "Last 6 hours",
    showTable: "Show as table",
    noKey: "Challenge rules need a CAPTCHA site key",
  },
  ar: {
    newRule: "قاعدة جديدة",
    edit: "تعديل",
    cidrs: "نطاقات IP (CIDR)",
    create: "إنشاء القاعدة",
    del: "حذف",
    tabAbuse: "إساءة الاستخدام",
    tabProtection: "الحماية",
    tabGeneral: "عام",
    h6: "آخر 6 ساعات",
    showTable: "عرض كجدول",
    noKey: "قواعد التحدي تحتاج مفتاح موقع CAPTCHA",
  },
};
for (const lang of ["en", "ar"]) {
  const L = W5[lang];
  p = await open("#/access-rules", { lang });
  await p.getByText("203.0.113.0/24").first().waitFor();
  await p.waitForTimeout(400);
  await shot(p, `32-access-rules-list-${lang}`, { fullPage: true });
  // invalid CIDR -> inline errors
  await p.getByRole("button", { name: L.newRule }).click();
  await p.getByRole("textbox", { name: L.cidrs }).fill("203.0.113.0/24\n999.1.1.1");
  await p.locator("button", { hasText: L.create }).last().click();
  await p.waitForTimeout(500);
  await shot(p, `33-access-rule-editor-errors-${lang}`);
  await p.context().close();

  // challenge rule on a room without a CAPTCHA key -> warning in the editor and delete dialog
  p = await open("#/access-rules", { lang });
  await p.getByText("203.0.113.0/24").first().waitFor();
  await p.waitForTimeout(600);
  await p
    .getByRole("row")
    .filter({ hasText: "aB3dE6gH9jK2mN5pQ8sT1v" })
    .getByRole("button", { name: L.edit })
    .click();
  await p.waitForTimeout(700);
  await shot(p, `34-access-rule-editor-captcha-warning-${lang}`);
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  await p.getByRole("button", { name: L.del }).first().click();
  await p.waitForTimeout(400);
  await shot(p, `35-access-rule-delete-${lang}`);
  await p.context().close();

  for (const dark of [false, true]) {
    if (dark && lang === "ar") continue;
    p = await open("#/rooms/egypt-morocco", { lang, dark });
    await p.getByRole("tab", { name: L.tabAbuse }).click();
    await p.getByText(L.h6).waitFor();
    await p.waitForTimeout(500);
    await p.getByRole("button", { name: L.h6 }).click();
    await p.waitForTimeout(700);
    await p.getByRole("button", { name: L.showTable }).click();
    await p.waitForTimeout(300);
    await shot(p, `36-abuse-tab-${lang}${dark ? "-dark" : ""}`, { fullPage: true });
    await p.context().close();
  }

  p = await open("#/rooms/jazz-night", { lang });
  await p.waitForTimeout(800);
  await shot(p, `37-safety-net-settings-${lang}`, { fullPage: true });
  await p.context().close();

  p = await open("#/rooms/ahly-zamalek", { lang });
  await p.getByRole("tab", { name: L.tabProtection }).click();
  await p.waitForTimeout(800);
  await shot(p, `38-attested-pow-captcha-warning-${lang}`, { fullPage: true });
  await p.context().close();
}

// ---------- wave 6: room settings, invites, report, back-end health, republish warning ----------
const W6 = {
  en: {
    tabFlow: "Flow",
    tabGeneral: "General",
    tabProtection: "Protection",
    tabInvites: "Invites",
    tabReport: "Report",
    min: "Minimum (visitors / minute)",
    newList: "New list",
    nameLabel: "List name",
    createList: "Create list",
    generate: "Generate codes",
    generateGo: "Generate",
    import: "Import",
    importTitle: "Import entries",
    importCodes: "Codes, one per line",
    importGo: "Import",
    issue: "Issue links",
    issueGo: "Issue links",
    deleteList: "Delete list",
    reveal: "You will not see these again",
    showTable: "Show as table",
    del: "Delete",
  },
  ar: {
    tabFlow: "التدفق",
    tabGeneral: "عام",
    tabProtection: "الحماية",
    tabInvites: "الدعوات",
    tabReport: "التقرير",
    min: "الحد الأدنى (زائر / دقيقة)",
    newList: "قائمة جديدة",
    nameLabel: "اسم القائمة",
    createList: "إنشاء القائمة",
    generate: "إنشاء رموز",
    generateGo: "إنشاء",
    import: "استيراد",
    importTitle: "استيراد إدخالات",
    importCodes: "الرموز، واحد في كل سطر",
    importGo: "استيراد",
    issue: "إصدار روابط",
    issueGo: "إصدار الروابط",
    deleteList: "حذف القائمة",
    reveal: "لن تراها مرة أخرى",
    showTable: "عرض كجدول",
    del: "حذف",
  },
};
for (const lang of ["en", "ar"]) {
  const L = W6[lang];

  // Flow tab: dynamic outflow (healthy back end), concurrency cap, back-end health panel.
  p = await open("#/rooms/egypt-morocco", { lang });
  await p.getByRole("tab", { name: L.tabFlow }).click();
  await p.locator('[data-verdict="ok"]').waitFor();
  await p.waitForTimeout(500);
  await shot(p, `39-room-flow-dynamic-outflow-${lang}`, { fullPage: true });
  // Rule violations: min above the fixed outflow, bucket rule at the minimum.
  const min = p.getByRole("textbox", { name: L.min });
  await min.fill("9000");
  await min.press("Enter");
  await p.waitForTimeout(400);
  await shot(p, `40-room-flow-validation-${lang}`, { fullPage: true });
  await p.context().close();

  // Breaching back end (dark) and stale back end.
  p = await open("#/rooms/ahly-zamalek", { lang, dark: lang === "en" });
  await p.getByRole("tab", { name: L.tabFlow }).click();
  await p.locator('[data-verdict="breach"]').waitFor();
  await p.waitForTimeout(400);
  await shot(p, `41-backend-health-breach-${lang}`, { fullPage: true });
  await p.context().close();
  p = await open("#/rooms/cup-final", { lang });
  await p.getByRole("tab", { name: L.tabFlow }).click();
  await p.locator('[data-verdict="stale"]').waitFor();
  await p.waitForTimeout(400);
  await shot(p, `42-backend-health-stale-${lang}`, { fullPage: true });
  await p.context().close();

  // Access mode and notifications.
  p = await open("#/rooms/presale-members", { lang });
  await p.waitForTimeout(900);
  await shot(p, `43-room-access-invite-${lang}`, { fullPage: true });
  await p.context().close();
  p = await open("#/rooms/ahly-zamalek", { lang });
  await p.getByRole("tab", { name: L.tabProtection }).click();
  await p.waitForTimeout(600);
  await shot(p, `44-room-notifications-${lang}`, { fullPage: true });
  await p.context().close();

  // Invites tab.
  p = await open("#/rooms/presale-members", { lang });
  await p.getByRole("tab", { name: L.tabInvites }).click();
  await p.getByText("Partner codes").waitFor();
  await p.waitForTimeout(500);
  await shot(p, `45-invites-tab-${lang}`, { fullPage: true });
  await p.getByRole("button", { name: L.newList }).click();
  await p.getByRole("textbox", { name: L.nameLabel }).waitFor();
  await p.waitForTimeout(400);
  await shot(p, `46-invites-create-list-${lang}`);
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  await p
    .getByRole("row")
    .filter({ hasText: "Partner codes" })
    .getByRole("button", { name: L.import })
    .click();
  await p
    .getByRole("textbox", { name: L.importCodes })
    .fill("abcd-1234\nWXYZ 9876\nabcd1234\ncode\n");
  await p.waitForTimeout(400);
  await shot(p, `47-invites-import-${lang}`);
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  await p
    .getByRole("row")
    .filter({ hasText: "Partner codes" })
    .getByRole("button", { name: L.generate })
    .click();
  await p.locator("button", { hasText: L.generateGo }).last().click();
  await p.getByText(L.reveal).waitFor();
  await p.waitForTimeout(500);
  await shot(p, `48-invites-codes-shown-once-${lang}`);
  await p.context().close();

  p = await open("#/rooms/presale-members", { lang });
  await p.getByRole("tab", { name: L.tabInvites }).click();
  await p.getByText("Press and sponsors").waitFor();
  await p
    .getByRole("row")
    .filter({ hasText: "Press and sponsors" })
    .getByRole("button", { name: L.issue })
    .click();
  await p.locator("button", { hasText: L.issueGo }).last().click();
  await p.getByText(L.reveal).waitFor();
  await p.waitForTimeout(500);
  await shot(p, `49-invites-links-shown-once-${lang}`);
  await p.context().close();

  p = await open("#/rooms/presale-members", { lang });
  await p.getByRole("tab", { name: L.tabInvites }).click();
  await p.getByText("Press and sponsors").waitFor();
  await p.getByRole("button", { name: new RegExp(`${L.deleteList}.*Press`) }).click();
  await p.waitForTimeout(500);
  await shot(p, `50-invites-delete-${lang}`);
  await p.context().close();

  // Report tab (light, dark, table fallback).
  for (const dark of [false, true]) {
    if (dark && lang === "ar") continue;
    p = await open("#/rooms/egypt-morocco", { lang, dark });
    await p.getByRole("tab", { name: L.tabReport }).click();
    await p.locator("svg[role=img]").first().waitFor();
    await p.waitForTimeout(600);
    await p.getByRole("button", { name: L.showTable }).click();
    await p.waitForTimeout(300);
    await shot(p, `51-report-tab-${lang}${dark ? "-dark" : ""}`, { fullPage: true });
    await p.context().close();
  }

  // Republish warning after a rule change: the presale room's Valkey instance is unreachable.
  p = await open("#/access-rules", { lang });
  await p.getByText("203.0.113.0/24").first().waitFor();
  await p.getByRole("button", { name: L.del }).first().click();
  await p.waitForTimeout(400);
  await p.locator("button", { hasText: L.del }).last().click();
  await p.getByRole("alert").first().waitFor();
  await p.waitForTimeout(500);
  await shot(p, `52-republish-warning-${lang}`);
  await p.context().close();
}

// Wave 7: theme designer polish (contrast checker, devices, undo, move buttons, upload errors, leave guard).
const W7 = {
  en: {
    secondary: "Secondary text",
    contrast: "Contrast checker (WCAG AA)",
    tablet: "Tablet",
    desktop: "Desktop",
    structure: "Page structure",
    undo: "Undo (Ctrl+Z)",
    leave: "Leave without saving?",
    failed: "Upload failed",
    rtl: "AR · RTL",
    logo: "Logo",
  },
  ar: {
    secondary: "النص الثانوي",
    contrast: "فاحص التباين (WCAG AA)",
    tablet: "جهاز لوحي",
    desktop: "حاسوب",
    structure: "بنية الصفحة",
    undo: "تراجع (Ctrl+Z)",
    leave: "المغادرة دون حفظ؟",
    failed: "فشل الرفع",
    rtl: "AR · RTL",
    logo: "الشعار",
  },
};
for (const lang of ["en", "ar"]) {
  const L = W7[lang];
  p = await open("#/layouts/layout-derby-night", { width: 1680, height: 1100, lang });
  await p.getByText(L.contrast).waitFor();
  // a failing pair: secondary text #cccccc on the light background
  await p
    .getByRole("button", { name: new RegExp(`${L.secondary}: #`) })
    .first()
    .click();
  await p.getByRole("textbox", { name: /hex/ }).fill("#cccccc");
  await p.keyboard.press("Enter");
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  await p.getByText(L.contrast).scrollIntoViewIfNeeded();
  await previewReady(p);
  await shot(p, `53-contrast-checker-${lang}`);
  await p
    .getByRole("radio", { name: new RegExp(L.tablet) })
    .click()
    .catch(() => {});
  await p.waitForTimeout(800);
  await shot(p, `54-preview-tablet-${lang}`);
  // upload error: a PDF is refused before it is sent
  await p
    .locator("input[type=file]")
    .first()
    .setInputFiles({
      name: "logo.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4"),
    });
  await p.getByText(L.failed).first().waitFor();
  await p.getByText(L.failed).first().scrollIntoViewIfNeeded();
  await p.waitForTimeout(300);
  await shot(p, `55-upload-error-${lang}`);
  // unsaved-changes guard
  await p.evaluate(() => {
    location.hash = "#/rooms";
  });
  await p.getByText(L.leave).waitFor();
  await p.waitForTimeout(400);
  await shot(p, `56-leave-guard-${lang}`);
  await p.context().close();

  p = await open("#/layouts/layout-concert-hall", { width: 1680, height: 1000, lang });
  await p.getByRole("tab", { name: L.structure }).click();
  await previewReady(p);
  await p.waitForTimeout(500);
  await shot(p, `57-blocks-move-buttons-${lang}`);
  await p.context().close();
}

await browser.close();
stop();
