import type { AdminRole, AuditEntry, RoomDraft } from "@flowgate/protocol";
import { defaultRoomDraft } from "../forms/roomForm.ts";

const iso = (offsetMin: number, base = Date.now()) =>
  new Date(base + offsetMin * 60_000).toISOString();

export interface SeedRoom {
  draft: RoomDraft;
  status: "draft" | "published";
  phase: "queue" | "pre" | "dormant" | null;
  version: number | null;
  updatedBy: string;
  /** Signed state document present in Redis (default true). */
  statePublished?: boolean;
}

export function seedRooms(base = Date.now()): SeedRoom[] {
  const a: RoomDraft = {
    ...defaultRoomDraft("egypt-morocco"),
    displayName: { en: "Egypt vs Morocco", ar: "مصر ضد المغرب" },
    venue: {
      en: "Cairo International Stadium",
      ar: "استاد القاهرة الدولي",
    },
    outflowPerMin: 5000,
    captcha: { mode: "always", siteKey: "0x4AAAAAAA-demo-site-key" },
    expectedPeak: 1_800_000,
    layoutId: "layout-derby-night",
    allowedLayoutIds: ["layout-derby-night", "layout-concert-hall"],
    schedule: {
      prequeueStartAt: iso(-90, base),
      startAt: iso(-60, base),
      endAt: iso(180, base),
      timezone: "Africa/Cairo",
    },
    message: { en: "Gates open at 18:00.", ar: "تفتح البوابات الساعة 6 مساءً." },
    dynamicOutflow: {
      backend: "checkout-main",
      minPerMin: 1000,
      maxPerMin: 8000,
      increasePct: 10,
      decreaseFactor: 0.7,
      stepSec: 30,
      sloP95Ms: 1500,
      sloErrorRate: 0.02,
      staleAfterSec: 90,
    },
    concurrencyCap: 8000,
    tazkartiEventId: "evt-2027-1042",
  };
  const b: RoomDraft = {
    ...defaultRoomDraft("ahly-zamalek"),
    displayName: { en: "Al Ahly vs Zamalek", ar: "الأهلي ضد الزمالك" },
    venue: { en: "Cairo International Stadium", ar: "استاد القاهرة الدولي" },
    outflowPerMin: 3000,
    identityPolicy: "optional",
    layoutId: "layout-derby-night",
    allowedLayoutIds: ["layout-derby-night"],
    schedule: {
      prequeueStartAt: iso(25, base),
      startAt: iso(55, base),
      endAt: iso(300, base),
      timezone: "Africa/Cairo",
    },
    notify: { enabled: true, leadSec: 120 },
    dynamicOutflow: {
      backend: "checkout-presale",
      minPerMin: 500,
      maxPerMin: 4000,
      increasePct: 8,
      decreaseFactor: 0.7,
      stepSec: 30,
      sloP95Ms: 1000,
      sloErrorRate: 0.02,
      staleAfterSec: 60,
    },
  };
  const c: RoomDraft = {
    ...defaultRoomDraft("jazz-night"),
    displayName: { en: "Cairo Jazz Night", ar: "ليلة الجاز في القاهرة" },
    venue: { en: "Cairo Opera House", ar: "دار الأوبرا المصرية" },
    mode: "safety_net",
    outflowPerMin: 800,
    pow: { enabled: false, diff: 16 },
    captcha: { mode: "off", siteKey: null },
    schedule: { prequeueStartAt: null, startAt: null, endAt: null, timezone: "Africa/Cairo" },
  };
  c.redisInstance = "tickets-hot";
  c.safetyNet = {
    activatePerMin: 6000,
    deactivatePerMin: 1500,
    deactivateAfterMin: 20,
    timeoutPolicy: "open",
    timeoutSessionMin: 3,
    tryPassTimeoutMs: 500,
  };
  const d: RoomDraft = {
    ...defaultRoomDraft("cup-final"),
    displayName: { en: "Cup Final", ar: "نهائي الكأس" },
    venue: { en: "Borg El Arab Stadium", ar: "استاد برج العرب" },
    outflowPerMin: 4000,
    redisInstance: "tickets-hot",
    schedule: {
      prequeueStartAt: iso(2 * 24 * 60, base),
      startAt: iso(2 * 24 * 60 + 30, base),
      endAt: iso(2 * 24 * 60 + 300, base),
      timezone: "Africa/Cairo",
    },
    dynamicOutflow: {
      backend: "checkout-cup",
      minPerMin: 800,
      maxPerMin: 6000,
      increasePct: 10,
      decreaseFactor: 0.7,
      stepSec: 30,
      sloP95Ms: 1500,
      sloErrorRate: 0.02,
      staleAfterSec: 90,
    },
  };
  // Invite-only presale pinned to an unreachable Valkey instance: republishes to it fail (review #86).
  const e: RoomDraft = {
    ...defaultRoomDraft("presale-members"),
    displayName: { en: "Members presale", ar: "البيع المسبق للأعضاء" },
    venue: { en: "Cairo International Stadium", ar: "استاد القاهرة الدولي" },
    access: "invite",
    identityPolicy: "required",
    outflowPerMin: 1500,
    redisInstance: "tickets-eu",
    schedule: {
      prequeueStartAt: iso(60, base),
      startAt: iso(90, base),
      endAt: iso(400, base),
      timezone: "Africa/Cairo",
    },
  };
  return [
    { draft: a, status: "published", phase: "queue", version: 14, updatedBy: "mona.tarek" },
    { draft: b, status: "published", phase: "pre", version: 3, updatedBy: "omar.hassan" },
    { draft: c, status: "draft", phase: null, version: null, updatedBy: "mona.tarek" },
    {
      draft: d,
      status: "published",
      phase: "dormant",
      version: 1,
      updatedBy: "omar.hassan",
      statePublished: false,
    },
    { draft: e, status: "published", phase: "dormant", version: 2, updatedBy: "omar.hassan" },
  ];
}

/** Configured Valkey instances (`GET /redis-instances`); `roomCount` is computed by the mock. */
export const REDIS_INSTANCES: { name: string; kind: "url" | "sentinel"; pingMs: number | null }[] =
  [
    { name: "default", kind: "url", pingMs: 1 },
    { name: "tickets-hot", kind: "sentinel", pingMs: 3 },
    { name: "tickets-eu", kind: "sentinel", pingMs: null },
  ];

export const ROLE_SETS: Record<string, AdminRole[]> = {
  admin: ["admin"],
  operator: ["operator"],
  viewer: ["viewer"],
  room_editor: ["room_editor"],
  layout_editor: ["layout_editor"],
};

export function seedAudit(base = Date.now()): AuditEntry[] {
  const e = (
    n: number,
    min: number,
    actor: string,
    action: string,
    entity: string,
    entityId: string,
    before: unknown,
    after: unknown,
  ): AuditEntry => ({
    id: `aud-${n}`,
    actor,
    action,
    entity,
    entityId,
    before,
    after,
    at: iso(min, base),
  });
  return [
    e(
      1,
      -7,
      "mona.tarek",
      "room.outflow",
      "room",
      "egypt-morocco",
      { perMin: 4500 },
      { perMin: 5000 },
    ),
    e(
      2,
      -42,
      "mona.tarek",
      "room.command",
      "room",
      "egypt-morocco",
      { phase: "pre" },
      { phase: "queue" },
    ),
    e(
      3,
      -95,
      "omar.hassan",
      "room.publish",
      "room",
      "egypt-morocco",
      { version: 13 },
      { version: 14 },
    ),
    e(
      4,
      -180,
      "dina.samir",
      "layout.publish",
      "layout",
      "layout-derby-night",
      { version: 1 },
      { version: 2 },
    ),
    e(
      5,
      -300,
      "omar.hassan",
      "room.update",
      "room",
      "ahly-zamalek",
      { outflowPerMin: 2500 },
      { outflowPerMin: 3000 },
    ),
    e(6, -1500, "dina.samir", "layout.create", "layout", "layout-concert-hall", null, {
      presetId: "concert",
    }),
    e(7, -2900, "mona.tarek", "room.create", "room", "jazz-night", null, { mode: "safety_net" }),
  ];
}
