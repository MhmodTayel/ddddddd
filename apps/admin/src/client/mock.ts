import { PRESETS, withAssetOrigin } from "@flowgate/layout-presets";
import type {
  AbuseReport,
  AccessRuleInput,
  AccessRuleRecord,
  AddInviteEntriesRequest,
  AddInviteEntriesResponse,
  AdminPermission,
  AdminUser,
  AssetKind,
  AssetUploadResponse,
  AuditEntry,
  BackendHealth,
  BroadcastRequest,
  CreateIntegrationRequest,
  CreateIntegrationResponse,
  CreateInviteListRequest,
  CreateLayoutRequest,
  IntegrationDetail,
  IntegrationPatch,
  IntegrationRule,
  IntegrationSummary,
  IntegrationVersionSummary,
  InviteListSummary,
  IssueInviteTokensRequest,
  IssueInviteTokensResponse,
  LayoutDetail,
  LayoutDoc,
  LayoutMode,
  LayoutPresetSummary,
  LayoutSummary,
  LayoutValidationResult,
  LayoutVersionSummary,
  OutflowRequest,
  Page,
  PublishIntegrationResponse,
  PublishLayoutResponse,
  PublishRoomResponse,
  RedisInstanceSummary,
  RepublishResult,
  RoomCommand,
  RoomCommandRequest,
  RoomDetail,
  RoomDraft,
  RoomLive,
  RoomPhase,
  RoomReport,
  RoomStatsPoint,
  RoomSummary,
  RoomVersionSummary,
  RotateReadKeyResponse,
  SlotName,
  ValidationIssue,
  VisitorCancelRequest,
  VisitorLookup,
  VisitorStatus,
} from "@flowgate/protocol";
import { can } from "@flowgate/protocol";
import { parseRuleForm, ruleToForm } from "../forms/accessRules.ts";
import { validateCreate, validateRules } from "../forms/integration.ts";
import { validateCount, validateInviteList, validateKeys } from "../forms/invites.ts";
import { buildPatch, validateRoomDraft } from "../forms/roomForm.ts";
import { hasErrors, localIssues } from "../layout/draft.ts";
import { MAX_INVITE_BATCH, normalizeCode, reportToCsv } from "../lib/csv.ts";
import { mockAbuseReport, seedAccessRules } from "./mockAbuse.ts";
import { REDIS_INSTANCES, ROLE_SETS, seedAudit, seedRooms } from "./mockData.ts";
import {
  fakeInviteToken,
  mockReportMinutes,
  randomCode,
  seedBackendHealth,
  summarizeMinutes,
} from "./mockWave6.ts";
import { AdminApiError } from "./problem.ts";
import type { RepublishListener } from "./republish.ts";
import type { AdminClient, AuditQuery, ListRoomsQuery, UploadOptions } from "./types.ts";

interface RoomRec {
  draft: RoomDraft;
  published: RoomDraft | null;
  revision: number;
  version: number | null;
  versions: RoomVersionSummary[];
  phase: RoomPhase | null;
  updatedAt: string;
  updatedBy: string;
  publishedAt: string | null;
  /** The signed state document exists in Redis (false → the data plane answers 503). */
  statePublished: boolean;
}
interface IntegrationRec {
  id: string;
  name: string;
  hmacKid: string;
  queueBaseUrl: string | null;
  cookieDomain: string | null;
  rules: IntegrationRule[];
  published: IntegrationSnapshot | null;
  revision: number;
  version: number | null;
  publishedAt: string | null;
  versions: IntegrationVersionSummary[];
  readKeyHash: string;
  updatedAt: string;
  updatedBy: string;
}
type IntegrationSnapshot = Pick<
  IntegrationRec,
  "name" | "hmacKid" | "queueBaseUrl" | "cookieDomain" | "rules"
>;
interface VisitorRec {
  status: VisitorStatus;
  lane: "cohort" | "fifo";
  usersAhead: number | null;
  identityBound: boolean;
  joinedAt: string;
  eligibleUntil: string | null;
}
interface InviteListRec {
  summary: InviteListSummary;
  /** Entries that exist only as a count (seeded data). */
  baseline: number;
  /** Normalised keys added in this session (duplicate detection). */
  keys: Set<string>;
}
interface LayoutRec {
  id: string;
  name: string;
  presetId: string | null;
  draft: LayoutDoc;
  updatedAt: string;
  updatedBy: string;
  approvedBy: string | null;
  versions: LayoutVersionSummary[];
}

export interface MockOptions {
  role?: string;
  /** Origin the queue page (and so preset assets inside layouts) is served from. */
  assetOrigin?: string;
  latencyMs?: number;
  now?: () => number;
}

const hash = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0").repeat(8);
};

/** Pseudo-random but deterministic wobble in [-1, 1]. */
const wobble = (t: number, seed: number) =>
  Math.sin(t / 7000 + seed) * 0.6 + Math.sin(t / 2300 + seed * 3) * 0.4;

/** Simulates server-side HTML sanitization: returns cleaned html and the removed list. */
export function sanitizeHtml(html: string, locale: string): { html: string; removed: string[] } {
  const removed: string[] = [];
  let out = html;
  for (const tag of ["script", "style", "iframe", "form", "object"]) {
    const re = new RegExp(`<${tag}\\b[\\s\\S]*?(?:</${tag}>|/>)`, "gi");
    if (re.test(out)) {
      removed.push(`<${tag}> in ${locale}`);
      out = out.replace(re, "");
    }
  }
  if (/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/i.test(out)) {
    removed.push(`inline event handlers in ${locale}`);
    out = out.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, "");
  }
  if (/\sstyle\s*=\s*("[^"]*"|'[^']*')/i.test(out)) {
    removed.push(`style attributes in ${locale}`);
    out = out.replace(/\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, "");
  }
  if (/(href|src)\s*=\s*"(javascript|data):/i.test(out)) {
    removed.push(`javascript:/data: URLs in ${locale}`);
    out = out.replace(/(href|src)\s*=\s*"(javascript|data):[^"]*"/gi, "");
  }
  return { html: out, removed };
}

export class MockAdminClient implements AdminClient {
  private readonly now: () => number;
  private readonly latency: number;
  private readonly origin: string;
  private user: AdminUser;
  private rooms = new Map<string, RoomRec>();
  private layouts = new Map<string, LayoutRec>();
  private audit: AuditEntry[];
  private liveStart: Map<string, number> = new Map();
  private visitors = new Map<string, VisitorRec>();
  private integrations = new Map<string, IntegrationRec>();
  private seq = 100;
  private accessRules: AccessRuleRecord[] = [];
  private inviteLists = new Map<string, InviteListRec>();
  private backendHealth: Omit<BackendHealth, "roomIds">[] = [];
  private readonly republishListeners = new Set<RepublishListener>();

  constructor(opts: MockOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.latency = opts.latencyMs ?? 120;
    this.origin = opts.assetOrigin ?? "http://localhost:5173";
    const roles = ROLE_SETS[opts.role ?? "admin"] ?? ROLE_SETS.admin ?? ["admin"];
    this.user = {
      id: "mona.tarek",
      name: "Mona Tarek",
      email: "mona.tarek@tazkarti.example",
      roles,
    };
    const t = this.now();
    this.audit = seedAudit(t);
    for (const s of seedRooms(t)) {
      const published = s.status === "published";
      const at = new Date(t - 95 * 60_000).toISOString();
      this.rooms.set(s.draft.id, {
        draft: s.draft,
        published: published ? structuredClone(s.draft) : null,
        revision: 1,
        version: s.version,
        versions:
          published && s.version
            ? [s.version, s.version - 1, s.version - 2]
                .filter((v) => v > 0)
                .map((v, i) => ({
                  version: v,
                  hash: hash(`${s.draft.id}${v}`),
                  publishedAt: new Date(t - (95 + i * 700) * 60_000).toISOString(),
                  publishedBy: i === 0 ? "omar.hassan" : "mona.tarek",
                }))
            : [],
        phase: s.phase,
        updatedAt: at,
        updatedBy: s.updatedBy,
        publishedAt: published ? at : null,
        statePublished: s.statePublished ?? true,
      });
    }
    this.liveStart.set("egypt-morocco", t);
    this.seedLayouts(t);
    this.seedVisitors(t);
    this.seedIntegrations(t);
    this.accessRules = seedAccessRules(t);
    this.backendHealth = seedBackendHealth(t);
    this.seedInvites(t);
  }

  // ---------- plumbing ----------

  private async wait(): Promise<void> {
    if (this.latency > 0) await new Promise((r) => setTimeout(r, this.latency));
  }
  private need(p: AdminPermission): void {
    if (!can(this.user, p))
      throw new AdminApiError(403, "FORBIDDEN", `Your role cannot do this (${p}).`);
  }
  private room(id: string): RoomRec {
    const r = this.rooms.get(id);
    if (!r) throw new AdminApiError(404, "NOT_FOUND", `Room "${id}" does not exist.`);
    return r;
  }
  private layout(id: string): LayoutRec {
    const l = this.layouts.get(id);
    if (!l) throw new AdminApiError(404, "NOT_FOUND", `Layout "${id}" does not exist.`);
    return l;
  }
  private log(action: string, entity: string, entityId: string, before: unknown, after: unknown) {
    this.audit.unshift({
      id: `aud-${++this.seq}`,
      actor: this.user.id,
      action,
      entity,
      entityId,
      before,
      after,
      at: new Date(this.now()).toISOString(),
    });
  }
  private page<T>(items: T[]): Page<T> {
    return { items, nextCursor: null };
  }

  // ---------- me ----------

  async me(): Promise<AdminUser> {
    await this.wait();
    return this.user;
  }

  // ---------- rooms ----------

  private detail(r: RoomRec): RoomDetail {
    return {
      draft: structuredClone(r.draft),
      status: r.published ? "published" : "draft",
      revision: r.revision,
      publishedVersion: r.version,
      publishedAt: r.publishedAt,
      dirty: r.published === null || JSON.stringify(r.published) !== JSON.stringify(r.draft),
      publishedDraft: r.published ? structuredClone(r.published) : null,
      updatedAt: r.updatedAt,
      updatedBy: r.updatedBy,
    };
  }

  async listRooms(q: ListRoomsQuery = {}): Promise<Page<RoomSummary>> {
    await this.wait();
    this.need("rooms.read");
    const term = (q.q ?? "").trim().toLowerCase();
    const items = [...this.rooms.values()]
      .filter((r) => !q.status || (r.published ? "published" : "draft") === q.status)
      .filter(
        (r) => !q.missingCaptchaKey || (r.published && !(r.published.captcha.siteKey ?? "").trim()),
      )
      .filter(
        (r) =>
          !term ||
          r.draft.id.includes(term) ||
          r.draft.displayName.en.toLowerCase().includes(term) ||
          r.draft.displayName.ar.includes(term),
      )
      .map(
        (r): RoomSummary => ({
          id: r.draft.id,
          displayName: r.draft.displayName,
          status: r.published ? "published" : "draft",
          mode: r.draft.mode,
          startAt: r.draft.schedule.startAt,
          outflowPerMin: r.draft.outflowPerMin,
          publishedVersion: r.version,
          phase: r.phase,
          updatedAt: r.updatedAt,
        }),
      );
    return this.page(items);
  }

  async createRoom(draft: RoomDraft): Promise<RoomDetail> {
    await this.wait();
    this.need("rooms.write");
    if (this.rooms.has(draft.id)) {
      throw new AdminApiError(409, "CONFLICT", `A room with id "${draft.id}" already exists.`);
    }
    const issues = [...validateRoomDraft(draft, { isNew: true }), ...this.instanceIssues(draft)];
    if (hasErrors(issues)) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "The room is not valid.", issues);
    }
    const rec: RoomRec = {
      draft: structuredClone(draft),
      published: null,
      revision: 1,
      version: null,
      versions: [],
      phase: null,
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: this.user.id,
      publishedAt: null,
      statePublished: false,
    };
    this.rooms.set(draft.id, rec);
    this.log("room.create", "room", draft.id, null, { mode: draft.mode });
    return this.detail(rec);
  }

  async getRoom(id: string): Promise<RoomDetail> {
    await this.wait();
    this.need("rooms.read");
    return this.detail(this.room(id));
  }

  async patchRoom(id: string, patch: Partial<RoomDraft>, revision: number): Promise<RoomDetail> {
    await this.wait();
    this.need("rooms.write");
    const r = this.room(id);
    if (!Number.isInteger(revision)) {
      throw new AdminApiError(428, "PRECONDITION_REQUIRED", "If-Match is required.");
    }
    if (revision !== r.revision) {
      throw new AdminApiError(
        409,
        "CONFLICT",
        `This room was changed by ${r.updatedBy} (revision ${r.revision}). Reload to see their changes.`,
      );
    }
    const next = { ...r.draft, ...patch, id: r.draft.id };
    if (next.redisInstance !== r.draft.redisInstance && this.isLive(r)) {
      throw new AdminApiError(
        409,
        "CONFLICT",
        "The Valkey instance cannot change while the room is published and live.",
      );
    }
    const issues = [...validateRoomDraft(next), ...this.instanceIssues(next)];
    if (hasErrors(issues)) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "The room is not valid.", issues);
    }
    this.log("room.update", "room", id, buildPatch(next, r.draft), patch);
    r.draft = next;
    r.revision += 1;
    r.updatedAt = new Date(this.now()).toISOString();
    r.updatedBy = this.user.id;
    return this.detail(r);
  }

  /** Same rule as the API: published and phase not idle/post (a room with no live state is free). */
  private isLive(r: RoomRec): boolean {
    return r.published !== null && r.phase !== null && r.phase !== "idle" && r.phase !== "post";
  }

  private instanceIssues(d: RoomDraft): ValidationIssue[] {
    return REDIS_INSTANCES.some((i) => i.name === d.redisInstance)
      ? []
      : [
          {
            path: "redisInstance",
            code: "unknown",
            message: `"${d.redisInstance}" is not a configured Valkey instance.`,
            severity: "error",
          },
        ];
  }

  private pushVersion(r: RoomRec): PublishRoomResponse {
    this.need("rooms.publish");
    const version = (r.version ?? 0) + 1;
    r.version = version;
    r.published = structuredClone(r.draft);
    r.statePublished = true;
    r.publishedAt = new Date(this.now()).toISOString();
    const h = hash(JSON.stringify(r.draft) + version);
    r.versions.unshift({ version, hash: h, publishedAt: r.publishedAt, publishedBy: this.user.id });
    return { version, hash: h, redisPushed: true };
  }

  async publishRoom(id: string): Promise<PublishRoomResponse> {
    await this.wait();
    this.need("rooms.publish");
    const r = this.room(id);
    const issues = validateRoomDraft(r.draft);
    if (
      r.draft.access === "invite" &&
      ![...this.inviteLists.values()].some((l) => l.summary.roomId === id)
    ) {
      issues.push({
        path: "", // as the real API: the code carries the rule (review #130)
        code: "access.noLists",
        message: "An invite-only room needs at least one invite list before it can be published.",
        severity: "error",
      });
    }
    if (hasErrors(issues)) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "The room is not valid.", issues);
    }
    const res = this.pushVersion(r);
    r.phase ??= "dormant";
    this.log("room.publish", "room", id, { version: res.version - 1 }, { version: res.version });
    return res;
  }

  async listRoomVersions(id: string): Promise<RoomVersionSummary[]> {
    await this.wait();
    this.need("rooms.read");
    return structuredClone(this.room(id).versions);
  }

  private startOf(id: string): number {
    let s = this.liveStart.get(id);
    if (s === undefined) {
      s = this.now();
      this.liveStart.set(id, s);
    }
    return s;
  }

  async getLive(id: string): Promise<RoomLive> {
    await this.wait();
    this.need("rooms.read");
    const r = this.room(id);
    const t = this.now();
    const phase: RoomPhase = r.phase ?? "idle";
    const target = r.draft.outflowPerMin;
    const elapsedMin = (t - this.startOf(id)) / 60_000;
    const running = phase === "queue";
    const rate = running ? Math.round(target * (0.97 + 0.03 * wobble(t, 1))) : 0;
    const waitingBase =
      phase === "pre" ? 0 : phase === "dormant" || phase === "idle" ? 0 : 1_412_906;
    const waiting = Math.max(
      0,
      Math.round(waitingBase - elapsedMin * target * 0.9 + wobble(t, 2) * 900),
    );
    const cohortN = phase === "pre" ? 0 : 1_730_000;
    const fifo = phase === "pre" ? 0 : 21_402 + Math.round(elapsedMin * 40);
    const admitted = Math.max(
      0,
      cohortN - Math.max(0, waiting - fifo) + Math.round(elapsedMin * 0),
    );
    const cap = Math.max(1, Math.round((target / 60) * r.draft.bucketBurstSec));
    const tokens = running ? Math.round(cap * (0.55 + 0.1 * wobble(t, 4))) : cap;
    const tickAge = running ? Math.round(420 + 380 * (0.5 + 0.5 * wobble(t, 5))) : null;
    return {
      rid: id,
      redisInstance: r.draft.redisInstance,
      statePublished: r.statePublished,
      phase,
      theta: admitted,
      cohortN,
      admittedCohort: admitted,
      admittedSeq: 0,
      seq: fifo,
      waiting,
      redeemed: Math.round(admitted * 0.968),
      cancelled: Math.round(cohortN * 0.011),
      bucketTokens: tokens,
      bucketCap: cap,
      rateTargetPerMin: running ? rate : 0,
      controller: running ? { holder: "flow-controller-2", epoch: 731 } : null,
      lastTickAt: running ? t - (tickAge ?? 0) : null,
      tickAgeMs: tickAge,
      t0At: running ? this.startOf(id) - 3_600_000 : null,
    };
  }

  async sendCommand(id: string, req: RoomCommandRequest): Promise<void> {
    await this.wait();
    this.need(req.cmd === "post" ? "rooms.end" : "rooms.operate");
    const r = this.room(id);
    const to: Record<RoomCommand, RoomPhase> = {
      pre: "pre",
      queue: "queue",
      pause: "paused",
      resume: "queue",
      post: "post",
    };
    const before = r.phase;
    r.phase = to[req.cmd];
    this.log(
      `room.command.${req.cmd}`,
      "room",
      id,
      { phase: before },
      { phase: r.phase, reason: req.reason },
    );
  }

  async setOutflow(id: string, req: OutflowRequest): Promise<PublishRoomResponse> {
    await this.wait();
    this.need("rooms.operate");
    if (!Number.isInteger(req.perMin) || req.perMin < 1) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "perMin must be a positive integer", [
        { path: "perMin", code: "range", message: "Must be ≥ 1", severity: "error" },
      ]);
    }
    const r = this.room(id);
    const before = r.draft.outflowPerMin;
    r.draft = { ...r.draft, outflowPerMin: req.perMin };
    if (r.published) r.published = { ...r.published, outflowPerMin: req.perMin };
    const res = this.pushVersion(r);
    this.log("room.outflow", "room", id, { perMin: before }, { perMin: req.perMin });
    return res;
  }

  async setBroadcast(id: string, req: BroadcastRequest): Promise<PublishRoomResponse> {
    await this.wait();
    this.need("rooms.operate");
    const r = this.room(id);
    const before = r.draft.message;
    r.draft = { ...r.draft, message: req.message };
    if (r.published) r.published = { ...r.published, message: req.message };
    const res = this.pushVersion(r);
    this.log("room.broadcast", "room", id, before, req.message);
    return res;
  }

  async getStats(
    id: string,
    range: { from?: string; to?: string } = {},
  ): Promise<RoomStatsPoint[]> {
    await this.wait();
    this.need("rooms.read");
    const r = this.room(id);
    const end = Math.floor((range.to ? Date.parse(range.to) : this.now()) / 60_000) * 60_000;
    const n = 30;
    const target = r.draft.outflowPerMin;
    const live = r.phase === "queue" || r.phase === "paused";
    const out: RoomStatsPoint[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const t = end - i * 60_000;
      const eff = live ? Math.round(target * (0.96 + 0.04 * wobble(t, 6))) : 0;
      out.push({
        minute: new Date(t).toISOString(),
        enqueued: live ? Math.round(2200 + 900 * wobble(t, 7) + (n - i) * 8) : 0,
        redeemed: Math.round(eff * 0.968),
        cancelled: live ? Math.round(30 + 12 * wobble(t, 8)) : 0,
        redeemThrottled: live ? Math.max(0, Math.round(60 + 70 * wobble(t, 9))) : 0,
        queueSize: live ? Math.round(1_700_000 - (n - i) * 8300 + 3000 * wobble(t, 10)) : null,
        outflowTarget: live ? target : null,
        outflowEff: live ? eff : null,
      });
    }
    return out;
  }

  // ---------- layouts ----------

  private seedLayouts(t: number): void {
    const mk = (id: string, name: string, presetId: string, versions: number, author: string) => {
      const preset = PRESETS.find((p) => p.id === presetId);
      if (!preset) return;
      const draft = withAssetOrigin(structuredClone(preset.doc), `${this.origin}/presets`);
      draft.layoutId = id;
      draft.name = name;
      const rec: LayoutRec = {
        id,
        name,
        presetId,
        draft,
        updatedAt: new Date(t - 180 * 60_000).toISOString(),
        updatedBy: author,
        approvedBy: null,
        versions: Array.from({ length: versions }, (_, i) => ({
          version: versions - i,
          hash: hash(`${id}${versions - i}`),
          publishedAt: new Date(t - (180 + i * 1500) * 60_000).toISOString(),
          publishedBy: "dina.samir",
          approvedBy: null,
        })),
      };
      this.layouts.set(id, rec);
    };
    mk("layout-derby-night", "Derby night", "stadium-night", 2, "dina.samir");
    mk("layout-concert-hall", "Concert hall", "concert", 0, "dina.samir");
  }

  private summary(l: LayoutRec): LayoutSummary {
    return {
      id: l.id,
      name: l.name,
      mode: l.draft.mode,
      presetId: l.presetId,
      publishedVersion: l.versions[0]?.version ?? null,
      draftUpdatedAt: l.updatedAt,
      draftUpdatedBy: l.updatedBy,
    };
  }
  private layoutDetail(l: LayoutRec): LayoutDetail {
    return {
      ...this.summary(l),
      draft: structuredClone(l.draft),
      needsApproval: l.draft.mode === "html" && l.approvedBy === null,
      approvedBy: l.approvedBy,
    };
  }

  async listLayouts(): Promise<Page<LayoutSummary>> {
    await this.wait();
    this.need("layouts.read");
    return this.page([...this.layouts.values()].map((l) => this.summary(l)));
  }

  async listPresets(): Promise<LayoutPresetSummary[]> {
    await this.wait();
    this.need("layouts.read");
    return PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      tags: p.tags,
      mode: p.mode,
      thumbnailUrl: p.thumbnail.replace("https://assets.flowgate.example", ""),
    }));
  }

  async createLayout(req: CreateLayoutRequest): Promise<LayoutDetail> {
    await this.wait();
    this.need("layouts.write");
    if (!req.name.trim()) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "Name is required.", [
        { path: "name", code: "required", message: "Name is required.", severity: "error" },
      ]);
    }
    if (req.presetId && !PRESETS.some((p) => p.id === req.presetId)) {
      throw new AdminApiError(404, "NOT_FOUND", `Preset "${req.presetId}" does not exist.`);
    }
    const START: Record<LayoutMode, string> = {
      theme: "classic",
      blocks: "info-sidebar",
      html: "html-starter",
    };
    const preset = PRESETS.find((p) => p.id === (req.presetId ?? START[req.mode ?? "theme"]));
    if (!preset)
      throw new AdminApiError(422, "VALIDATION_FAILED", "No starting layout for that mode.");
    const id = `layout-${
      req.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "new"
    }-${++this.seq}`;
    const draft = withAssetOrigin(structuredClone(preset.doc), `${this.origin}/presets`);
    draft.layoutId = id;
    draft.name = req.name.trim();
    const rec: LayoutRec = {
      id,
      name: draft.name,
      presetId: req.presetId ?? null,
      draft,
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: this.user.id,
      approvedBy: null,
      versions: [],
    };
    this.layouts.set(id, rec);
    this.log("layout.create", "layout", id, null, { presetId: req.presetId ?? null });
    return this.layoutDetail(rec);
  }

  async getLayout(id: string): Promise<LayoutDetail> {
    await this.wait();
    this.need("layouts.read");
    return this.layoutDetail(this.layout(id));
  }

  async putLayoutDraft(id: string, doc: LayoutDoc): Promise<LayoutDetail> {
    await this.wait();
    this.need("layouts.write");
    const l = this.layout(id);
    const bytes = JSON.stringify(doc).length;
    if (bytes > 64 * 1024)
      throw new AdminApiError(413, "PAYLOAD_TOO_LARGE", "Layout is larger than 64 KB.");
    l.draft = { ...structuredClone(doc), layoutId: id };
    l.name = doc.name;
    l.updatedAt = new Date(this.now()).toISOString();
    l.updatedBy = this.user.id;
    l.approvedBy = null; // any edit voids an approval
    this.log("layout.update", "layout", id, null, { mode: doc.mode });
    return this.layoutDetail(l);
  }

  private check(doc: LayoutDoc): LayoutValidationResult {
    const issues: ValidationIssue[] = localIssues(doc);
    const removed: string[] = [];
    const out: LayoutDoc = structuredClone(doc);
    if (doc.mode === "html" && doc.template && out.template) {
      for (const loc of doc.locales) {
        const src = doc.template.html[loc];
        if (src === undefined) continue;
        const s = sanitizeHtml(src, loc);
        out.template.html[loc] = s.html;
        removed.push(...s.removed);
        for (const r of s.removed) {
          issues.push({
            path: `template.html.${loc}`,
            code: "removed",
            message: `Removed ${r}.`,
            severity: "warning",
          });
        }
      }
      const all = Object.values(out.template.html).join("");
      out.template.slots = [
        ...new Set(
          [...all.matchAll(/<flowgate-slot\s+name="([a-z-]+)"/g)].map((m) => m[1] as SlotName),
        ),
      ];
    }
    const ok = !hasErrors(issues);
    return { ok, doc: ok ? out : null, issues, removed };
  }

  async validateLayout(id: string, doc?: LayoutDoc): Promise<LayoutValidationResult> {
    await this.wait();
    this.need("layouts.read");
    return this.check(doc ?? this.layout(id).draft);
  }

  async approveLayout(id: string): Promise<LayoutDetail> {
    await this.wait();
    this.need("layouts.approve");
    const l = this.layout(id);
    if (l.draft.mode !== "html") {
      throw new AdminApiError(422, "VALIDATION_FAILED", "Only HTML layouts need approval.");
    }
    if (l.updatedBy === this.user.id) {
      throw new AdminApiError(
        403,
        "FORBIDDEN",
        "A different person than the author must approve this HTML template.",
      );
    }
    l.approvedBy = this.user.id;
    this.log("layout.approve", "layout", id, null, { approvedBy: this.user.id });
    return this.layoutDetail(l);
  }

  async publishLayout(id: string): Promise<PublishLayoutResponse> {
    await this.wait();
    this.need("layouts.publish");
    const l = this.layout(id);
    const res = this.check(l.draft);
    if (!res.ok) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "The layout has errors.", res.issues);
    }
    if (l.draft.mode === "html" && !l.approvedBy) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "HTML templates need approval first.", [
        {
          path: "template",
          code: "approval",
          message: "A second person must approve this HTML template.",
          severity: "error",
        },
      ]);
    }
    const version = (l.versions[0]?.version ?? 0) + 1;
    l.versions.unshift({
      version,
      hash: hash(JSON.stringify(l.draft) + version),
      publishedAt: new Date(this.now()).toISOString(),
      publishedBy: this.user.id,
      approvedBy: l.approvedBy,
    });
    this.log("layout.publish", "layout", id, { version: version - 1 }, { version });
    return {
      version,
      layoutRef: `${id}@${version}`,
      url: `https://assets.flowgate.example/layouts/${id}/${version}.json`,
    };
  }

  async listLayoutVersions(id: string): Promise<LayoutVersionSummary[]> {
    await this.wait();
    this.need("layouts.read");
    return structuredClone(this.layout(id).versions);
  }

  async rollbackLayout(id: string, version: number): Promise<PublishLayoutResponse> {
    await this.wait();
    this.need("layouts.publish");
    const l = this.layout(id);
    if (!l.versions.some((v) => v.version === version)) {
      throw new AdminApiError(404, "NOT_FOUND", `Version ${version} does not exist.`);
    }
    const next = (l.versions[0]?.version ?? 0) + 1;
    l.versions.unshift({
      version: next,
      hash: hash(`${id}rollback${version}`),
      publishedAt: new Date(this.now()).toISOString(),
      publishedBy: this.user.id,
      approvedBy: l.approvedBy,
    });
    this.log(
      "layout.rollback",
      "layout",
      id,
      { version: next - 1 },
      { restored: version, version: next },
    );
    return {
      version: next,
      layoutRef: `${id}@${next}`,
      url: `https://assets.flowgate.example/layouts/${id}/${next}.json`,
    };
  }

  // ---------- assets & audit ----------

  async uploadAsset(
    file: File,
    kind: AssetKind,
    opts: UploadOptions = {},
  ): Promise<AssetUploadResponse> {
    await this.wait();
    this.need("assets.write");
    // Simulated transfer so the console shows its progress bar (instant when latency is 0).
    if (this.latency > 0) {
      for (const f of [0.25, 0.6, 0.9]) {
        if (opts.signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
        opts.onProgress?.(f);
        await new Promise((r) => setTimeout(r, this.latency));
      }
    }
    if (opts.signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
    opts.onProgress?.(1);
    const mimes = ["image/png", "image/jpeg", "image/webp", "image/avif", "image/svg+xml"];
    if (!mimes.includes(file.type)) {
      throw new AdminApiError(
        415,
        "UNSUPPORTED_MEDIA",
        `${file.type || "This file type"} is not supported.`,
      );
    }
    const limit = kind === "background" ? 600 * 1024 : 400 * 1024;
    if (file.size > limit) {
      throw new AdminApiError(413, "PAYLOAD_TOO_LARGE", `Image is larger than ${limit / 1024} KB.`);
    }
    const sha = hash(`${file.name}${file.size}`);
    // The mock cannot host files: a blob URL shows in the admin, but the queue page ignores it.
    const url =
      typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : `https://assets.flowgate.example/u/${sha}`;
    return {
      asset: {
        id: `upload-${sha.slice(0, 8)}`,
        url,
        sha256: sha,
        mime: file.type as AssetUploadResponse["asset"]["mime"],
        width: 512,
        height: 512,
      },
    };
  }

  async listAudit(q: AuditQuery = {}): Promise<Page<AuditEntry>> {
    await this.wait();
    this.need("audit.read");
    return this.page(
      this.audit.filter(
        (a) =>
          (!q.entity || a.entity === q.entity) && (!q.entityId || a.entityId.includes(q.entityId)),
      ),
    );
  }

  // ---------- Valkey instances ----------

  async listRedisInstances(): Promise<RedisInstanceSummary[]> {
    await this.wait();
    this.need("rooms.read");
    return REDIS_INSTANCES.map((i) => ({
      ...i,
      roomCount: [...this.rooms.values()].filter((r) => r.draft.redisInstance === i.name).length,
    }));
  }

  // ---------- visitor support ----------

  private seedVisitors(t: number): void {
    const at = (min: number) => new Date(t + min * 60_000).toISOString();
    const put = (rid: string, qid: string, v: VisitorRec) => this.visitors.set(`${rid}:${qid}`, v);
    put("egypt-morocco", "q-7f3a91c2d0", {
      status: "waiting",
      lane: "cohort",
      usersAhead: 412_906,
      identityBound: true,
      joinedAt: at(-118),
      eligibleUntil: null,
    });
    put("egypt-morocco", "q-aa01bb02e5", {
      status: "eligible",
      lane: "fifo",
      usersAhead: 0,
      identityBound: false,
      joinedAt: at(-31),
      eligibleUntil: at(4),
    });
    put("egypt-morocco", "q-10c0ffee77", {
      status: "redeemed",
      lane: "cohort",
      usersAhead: null,
      identityBound: true,
      joinedAt: at(-140),
      eligibleUntil: at(-50),
    });
  }

  private visitor(rid: string, qid: string): VisitorLookup {
    this.room(rid);
    const v = this.visitors.get(`${rid}:${qid}`);
    if (!v) {
      return {
        rid,
        qid,
        status: "unknown",
        lane: null,
        usersAhead: null,
        identityBound: false,
        joinedAt: null,
        eligibleUntil: null,
      };
    }
    return { rid, qid, ...v };
  }

  async lookupVisitor(rid: string, qid: string): Promise<VisitorLookup> {
    await this.wait();
    this.need("visitors.read");
    return this.visitor(rid, qid.trim());
  }

  async cancelVisitor(rid: string, qid: string, req: VisitorCancelRequest): Promise<VisitorLookup> {
    await this.wait();
    this.need("visitors.cancel");
    if (!req.reason.trim()) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "A reason is required.", [
        { path: "reason", code: "required", message: "A reason is required.", severity: "error" },
      ]);
    }
    const cur = this.visitor(rid, qid);
    if (cur.status !== "waiting" && cur.status !== "eligible") {
      throw new AdminApiError(
        409,
        "CONFLICT",
        `The ticket is ${cur.status} and cannot be cancelled.`,
      );
    }
    const v = this.visitors.get(`${rid}:${qid}`);
    if (v) {
      v.status = "cancelled";
      v.usersAhead = null;
      v.eligibleUntil = null;
    }
    this.log(
      "visitor.cancel",
      "visitor",
      `${rid}/${qid}`,
      { status: cur.status },
      { reason: req.reason },
    );
    return this.visitor(rid, qid);
  }

  // ---------- integrations ----------

  private seedIntegrations(t: number): void {
    const at = (min: number) => new Date(t + min * 60_000).toISOString();
    const rule = (
      name: string,
      validator: "path" | "host" | "header" | "cookie",
      operator: "starts-with" | "equals" | "exists",
      values: string[],
      action: IntegrationRule["action"],
      extra: { name?: string; negate?: boolean } = {},
    ): IntegrationRule => ({
      name,
      triggers: [
        {
          logic: "and",
          parts: [
            {
              validator,
              operator,
              values,
              negate: extra.negate ?? false,
              ignoreCase: true,
              ...(extra.name ? { name: extra.name } : {}),
            },
          ],
        },
      ],
      action,
    });
    const webRules: IntegrationRule[] = [
      rule("Egypt vs Morocco checkout", "path", "starts-with", ["/book/egypt-morocco"], {
        type: "queue",
        rid: "egypt-morocco",
        layoutId: "layout-derby-night",
        locale: "ar",
      }),
      rule("Derby checkout", "path", "starts-with", ["/book/ahly-zamalek"], {
        type: "queue",
        rid: "ahly-zamalek",
      }),
      rule(
        "Staff bypass",
        "header",
        "equals",
        ["1"],
        { type: "ignore", rid: "" },
        { name: "x-staff" },
      ),
    ];
    const mk = (
      id: string,
      name: string,
      kid: string,
      rules: IntegrationRule[],
      published: boolean,
      versions: number,
    ) => {
      const snap: IntegrationSnapshot = {
        name,
        hmacKid: kid,
        queueBaseUrl: "https://queue.tazkarti.example",
        cookieDomain: ".tazkarti.example",
        rules: structuredClone(rules),
      };
      this.integrations.set(id, {
        id,
        ...structuredClone(snap),
        published: published ? snap : null,
        revision: 1,
        version: published ? versions : null,
        publishedAt: published ? at(-200) : null,
        versions: published
          ? Array.from({ length: versions }, (_, i) => ({
              version: versions - i,
              hash: hash(`${id}${versions - i}`),
              publishedAt: at(-200 - i * 1900),
              publishedBy: i === 0 ? "omar.hassan" : "mona.tarek",
            }))
          : [],
        readKeyHash: hash(`${id}key`),
        updatedAt: at(-210),
        updatedBy: "omar.hassan",
      });
    };
    mk("tazkarti-web", "Tazkarti web", "tazkarti-web-2026-01", webRules, true, 4);
    mk(
      "tazkarti-app-api",
      "Tazkarti app API",
      "tazkarti-app-2026-01",
      webRules.slice(0, 1),
      false,
      0,
    );
  }

  private integration(id: string): IntegrationRec {
    const i = this.integrations.get(id);
    if (!i) throw new AdminApiError(404, "NOT_FOUND", `Integration "${id}" does not exist.`);
    return i;
  }

  private integrationSummary(i: IntegrationRec): IntegrationSummary {
    const snap: IntegrationSnapshot = {
      name: i.name,
      hmacKid: i.hmacKid,
      queueBaseUrl: i.queueBaseUrl,
      cookieDomain: i.cookieDomain,
      rules: i.rules,
    };
    return {
      id: i.id,
      name: i.name,
      hmacKid: i.hmacKid,
      queueBaseUrl: i.queueBaseUrl,
      publishedVersion: i.version,
      publishedAt: i.publishedAt,
      dirty: i.published === null || JSON.stringify(i.published) !== JSON.stringify(snap),
      ruleCount: i.rules.length,
    };
  }

  private integrationDetail(i: IntegrationRec): IntegrationDetail {
    return {
      ...this.integrationSummary(i),
      cookieDomain: i.cookieDomain,
      rules: structuredClone(i.rules),
      revision: i.revision,
      updatedAt: i.updatedAt,
      updatedBy: i.updatedBy,
    };
  }

  private readKey(): string {
    const bytes = new Uint8Array(24);
    globalThis.crypto.getRandomValues(bytes);
    return `fgrk_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  async listIntegrations(): Promise<IntegrationSummary[]> {
    await this.wait();
    this.need("integrations.read");
    return [...this.integrations.values()].map((i) => this.integrationSummary(i));
  }

  async createIntegration(req: CreateIntegrationRequest): Promise<CreateIntegrationResponse> {
    await this.wait();
    this.need("integrations.write");
    if (this.integrations.has(req.id)) {
      throw new AdminApiError(
        409,
        "CONFLICT",
        `An integration with id "${req.id}" already exists.`,
      );
    }
    const issues = validateCreate(req);
    if (Object.keys(issues).length > 0) {
      throw new AdminApiError(
        422,
        "VALIDATION_FAILED",
        "The integration is not valid.",
        Object.entries(issues).map(([path, message]) => ({
          path,
          code: "invalid",
          message,
          severity: "error" as const,
        })),
      );
    }
    const key = this.readKey();
    const rec: IntegrationRec = {
      id: req.id,
      name: req.name,
      hmacKid: req.hmacKid,
      queueBaseUrl: req.queueBaseUrl,
      cookieDomain: req.cookieDomain ?? null,
      rules: [],
      published: null,
      revision: 1,
      version: null,
      publishedAt: null,
      versions: [],
      readKeyHash: hash(key),
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: this.user.id,
    };
    this.integrations.set(rec.id, rec);
    this.log("integration.create", "integration", rec.id, null, { hmacKid: rec.hmacKid });
    return { integration: this.integrationDetail(rec), readKey: key };
  }

  async getIntegration(id: string): Promise<IntegrationDetail> {
    await this.wait();
    this.need("integrations.read");
    return this.integrationDetail(this.integration(id));
  }

  async patchIntegration(
    id: string,
    patch: IntegrationPatch,
    revision: number,
  ): Promise<IntegrationDetail> {
    await this.wait();
    this.need("integrations.write");
    const i = this.integration(id);
    if (!Number.isInteger(revision)) {
      throw new AdminApiError(428, "PRECONDITION_REQUIRED", "If-Match is required.");
    }
    if (revision !== i.revision) {
      throw new AdminApiError(
        409,
        "CONFLICT",
        `This integration was changed by ${i.updatedBy} (revision ${i.revision}).`,
      );
    }
    const issues = patch.rules ? validateRules(patch.rules) : {};
    if (Object.keys(issues).length > 0) {
      throw new AdminApiError(
        422,
        "VALIDATION_FAILED",
        "The rules are not valid.",
        Object.entries(issues).map(([path, message]) => ({
          path,
          code: "invalid",
          message,
          severity: "error" as const,
        })),
      );
    }
    if (patch.name !== undefined) i.name = patch.name;
    if (patch.hmacKid !== undefined) i.hmacKid = patch.hmacKid;
    if (patch.queueBaseUrl !== undefined) i.queueBaseUrl = patch.queueBaseUrl;
    if (patch.cookieDomain !== undefined) i.cookieDomain = patch.cookieDomain;
    if (patch.rules !== undefined) i.rules = structuredClone(patch.rules);
    i.revision += 1;
    i.updatedAt = new Date(this.now()).toISOString();
    i.updatedBy = this.user.id;
    this.log("integration.update", "integration", id, null, Object.keys(patch));
    return this.integrationDetail(i);
  }

  async publishIntegration(id: string): Promise<PublishIntegrationResponse> {
    await this.wait();
    this.need("integrations.publish");
    const i = this.integration(id);
    const version = (i.version ?? 0) + 1;
    i.version = version;
    i.publishedAt = new Date(this.now()).toISOString();
    i.published = {
      name: i.name,
      hmacKid: i.hmacKid,
      queueBaseUrl: i.queueBaseUrl,
      cookieDomain: i.cookieDomain,
      rules: structuredClone(i.rules),
    };
    const h = hash(JSON.stringify(i.published) + version);
    i.versions.unshift({ version, hash: h, publishedAt: i.publishedAt, publishedBy: this.user.id });
    this.log("integration.publish", "integration", id, { version: version - 1 }, { version });
    this.republish(null);
    return { version, hash: h };
  }

  async rotateReadKey(id: string): Promise<RotateReadKeyResponse> {
    await this.wait();
    this.need("integrations.write");
    const i = this.integration(id);
    const key = this.readKey();
    i.readKeyHash = hash(key);
    this.log("integration.rotate-key", "integration", id, null, null);
    return { readKey: key };
  }

  async listIntegrationVersions(id: string): Promise<IntegrationVersionSummary[]> {
    await this.wait();
    this.need("integrations.read");
    return structuredClone(this.integration(id).versions);
  }

  // ---------- access rules & abuse analytics ----------

  private parseRule(input: AccessRuleInput): AccessRuleInput {
    const { input: value, issues } = parseRuleForm(ruleToForm(input), this.now());
    if (value.roomId && !this.rooms.has(value.roomId)) {
      issues.push({
        path: "roomId",
        code: "unknown_room",
        message: `room ${value.roomId} does not exist`,
        severity: "error",
      });
    }
    if (issues.length > 0) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "The rule is not valid.", issues);
    }
    return value;
  }

  private rule(id: string): AccessRuleRecord {
    const r = this.accessRules.find((x) => x.id === id);
    if (!r) throw new AdminApiError(404, "NOT_FOUND", `access rule ${id} not found`);
    return r;
  }

  async listAccessRules(roomId?: string): Promise<AccessRuleRecord[]> {
    await this.wait();
    this.need("rules.read");
    return structuredClone(
      this.accessRules
        .filter((r) => !roomId || r.roomId === null || r.roomId === roomId)
        .sort((a, b) => a.priority - b.priority || Number(a.id) - Number(b.id)),
    );
  }

  async createAccessRule(input: AccessRuleInput): Promise<AccessRuleRecord> {
    await this.wait();
    this.need("rules.write");
    const value = this.parseRule(input);
    const rec: AccessRuleRecord = {
      ...value,
      id: String(++this.seq + 1000),
      createdAt: new Date(this.now()).toISOString(),
      createdBy: this.user.id,
      revision: 1,
      recentHits: 0,
    };
    this.accessRules.push(rec);
    this.log("access_rule.create", "access_rule", rec.id, null, value);
    this.republish(value.roomId);
    return structuredClone(rec);
  }

  private checkRuleRevision(rec: AccessRuleRecord, revision: number): void {
    if (!Number.isInteger(revision)) {
      throw new AdminApiError(428, "PRECONDITION_REQUIRED", "If-Match is required.");
    }
    if (revision !== rec.revision) {
      throw new AdminApiError(
        409,
        "CONFLICT",
        `This rule was changed (revision ${rec.revision}). Reload to see the changes.`,
      );
    }
  }

  async updateAccessRule(
    id: string,
    input: AccessRuleInput,
    revision: number,
  ): Promise<AccessRuleRecord> {
    await this.wait();
    this.need("rules.write");
    const rec = this.rule(id);
    this.checkRuleRevision(rec, revision);
    const value = this.parseRule(input);
    const before = { ...rec };
    Object.assign(rec, value, { revision: rec.revision + 1 });
    this.log("access_rule.update", "access_rule", id, before, value);
    this.republish(value.roomId);
    return structuredClone(rec);
  }

  async deleteAccessRule(id: string, revision: number): Promise<void> {
    await this.wait();
    this.need("rules.write");
    const rec = this.rule(id);
    this.checkRuleRevision(rec, revision);
    this.accessRules = this.accessRules.filter((r) => r.id !== id);
    this.log("access_rule.delete", "access_rule", id, rec, null);
    this.republish(rec.roomId);
  }

  async getAbuse(roomId: string, range: { from?: string; to?: string } = {}): Promise<AbuseReport> {
    await this.wait();
    this.need("rules.read");
    this.room(roomId);
    const to = range.to ?? new Date(Math.floor(this.now() / 60_000) * 60_000).toISOString();
    const from = range.from ?? new Date(Date.parse(to) - 3600_000).toISOString();
    if (Date.parse(to) - Date.parse(from) > 24 * 3600_000 || Date.parse(from) >= Date.parse(to)) {
      throw new AdminApiError(422, "VALIDATION_FAILED", "The range must be 0 to 24 hours.", [
        { path: "from", code: "range", message: "range must be 0..24 h", severity: "error" },
      ]);
    }
    return mockAbuseReport(roomId, from, to);
  }

  // ---------- wave 6: republish results, invites, reports, back-end health ----------

  onRepublish(listener: RepublishListener): () => void {
    this.republishListeners.add(listener);
    return () => this.republishListeners.delete(listener);
  }

  /**
   * Rule and integration changes republish the published rooms they affect (`roomId` null = all).
   * Rooms pinned to an unreachable Valkey instance (ping null) fail: saved, retried later.
   */
  private republish(roomId: string | null): RepublishResult {
    const unreachable = new Set(
      REDIS_INSTANCES.filter((i) => i.pingMs === null).map((i) => i.name),
    );
    const result: RepublishResult = { republishedRoomIds: [], failedRoomIds: [] };
    for (const r of this.rooms.values()) {
      if (!r.published || (roomId !== null && r.draft.id !== roomId)) continue;
      (unreachable.has(r.draft.redisInstance)
        ? result.failedRoomIds
        : result.republishedRoomIds
      ).push(r.draft.id);
    }
    if (result.failedRoomIds.length > 0) for (const l of this.republishListeners) l(result);
    return result;
  }

  private seedInvites(t: number): void {
    const room = "presale-members";
    const at = (min: number) => new Date(t + min * 60_000).toISOString();
    const put = (
      id: string,
      type: InviteListSummary["type"],
      name: string,
      entries: number,
      used: number,
      ago: number,
    ) =>
      this.inviteLists.set(id, {
        summary: {
          id,
          roomId: room,
          type,
          name,
          entries,
          used,
          createdAt: at(-ago),
          createdBy: "omar.hassan",
        },
        baseline: entries,
        keys: new Set(),
      });
    put("inv-1", "userId", "Season-ticket holders", 12_400, 3_120, 2 * 24 * 60);
    put("inv-2", "code", "Partner codes", 500, 188, 26 * 60);
    put("inv-3", "token", "Press and sponsors", 150, 12, 3 * 60);
  }

  private inviteList(id: string): InviteListRec {
    const l = this.inviteLists.get(id);
    if (!l) throw new AdminApiError(404, "NOT_FOUND", `Invite list "${id}" does not exist.`);
    return l;
  }

  private invalid(issues: ValidationIssue[], title: string): never {
    throw new AdminApiError(422, "VALIDATION_FAILED", title, issues);
  }

  async listInviteLists(roomId: string): Promise<InviteListSummary[]> {
    await this.wait();
    this.need("invites.read");
    this.room(roomId);
    return [...this.inviteLists.values()]
      .filter((l) => l.summary.roomId === roomId)
      .map((l) => ({ ...l.summary, entries: l.baseline + l.keys.size }));
  }

  async createInviteList(roomId: string, req: CreateInviteListRequest): Promise<InviteListSummary> {
    await this.wait();
    this.need("invites.write");
    this.room(roomId);
    const issues = validateInviteList(req.type, req.name);
    if (issues.length) this.invalid(issues, "The invite list is not valid.");
    const id = `inv-${++this.seq}`;
    const summary: InviteListSummary = {
      id,
      roomId,
      type: req.type,
      name: req.name.trim(),
      entries: 0,
      used: 0,
      createdAt: new Date(this.now()).toISOString(),
      createdBy: this.user.id,
    };
    this.inviteLists.set(id, { summary, baseline: 0, keys: new Set() });
    this.log("invite_list.create", "invite_list", id, null, { roomId, type: req.type });
    return { ...summary };
  }

  async addInviteEntries(
    listId: string,
    req: AddInviteEntriesRequest,
  ): Promise<AddInviteEntriesResponse> {
    await this.wait();
    this.need("invites.write");
    const l = this.inviteList(listId);
    const type = l.summary.type;
    if (type === "token")
      this.invalid(
        [
          {
            path: "type",
            code: "invalid",
            message: "Token lists take no entries here: issue links instead.",
            severity: "error",
          },
        ],
        "The entries are not valid.",
      );
    const hasGen = req.generate !== undefined;
    const hasKeys = req.keys !== undefined;
    if (hasGen === hasKeys) {
      this.invalid(
        [
          {
            path: "generate",
            code: "invalid",
            message: "Send either `generate` or `keys`.",
            severity: "error",
          },
        ],
        "The entries are not valid.",
      );
    }
    if (hasGen && type !== "code") {
      this.invalid(
        [
          {
            path: "generate",
            code: "invalid",
            message: "Only code lists can generate codes.",
            severity: "error",
          },
        ],
        "The entries are not valid.",
      );
    }
    const norm = (k: string) => (type === "code" ? normalizeCode(k) : k.trim());
    if (hasGen) {
      const issues = validateCount(req.generate ?? null, "generate");
      if (issues.length) this.invalid(issues, "The entries are not valid.");
      const codes: string[] = [];
      while (codes.length < (req.generate as number)) {
        const c = randomCode();
        if (!l.keys.has(c)) {
          l.keys.add(c);
          codes.push(c);
        }
      }
      this.log("invite_list.generate", "invite_list", listId, null, { count: codes.length });
      return { added: codes.length, duplicates: 0, codes };
    }
    const keys = (req.keys ?? []).map(norm).filter(Boolean);
    const issues = validateKeys(keys);
    if (issues.length) this.invalid(issues, "The entries are not valid.");
    let added = 0;
    let duplicates = 0;
    for (const k of keys) {
      if (l.keys.has(k)) duplicates++;
      else {
        l.keys.add(k);
        added++;
      }
    }
    this.log("invite_list.import", "invite_list", listId, null, { added, duplicates });
    return { added, duplicates };
  }

  async issueInviteTokens(
    listId: string,
    req: IssueInviteTokensRequest,
  ): Promise<IssueInviteTokensResponse> {
    await this.wait();
    this.need("invites.write");
    const l = this.inviteList(listId);
    if (l.summary.type !== "token") {
      this.invalid(
        [
          {
            path: "type",
            code: "invalid",
            message: "Only token lists issue invite links.",
            severity: "error",
          },
        ],
        "The request is not valid.",
      );
    }
    const issues = validateCount(req.count);
    const draft = this.room(l.summary.roomId).draft;
    const end = draft.schedule.endAt ? Date.parse(draft.schedule.endAt) : null;
    const limit = end === null ? null : Math.floor(end / 1000) + 86_400;
    if (req.exp !== undefined && limit !== null && req.exp > limit) {
      issues.push({
        path: "exp",
        code: "range",
        message: "exp cannot be later than the room end plus one day.",
        severity: "error",
      });
    }
    if (issues.length) this.invalid(issues, "The request is not valid.");
    const exp = req.exp ?? limit ?? Math.floor(this.now() / 1000) + 7 * 86_400;
    const links = Array.from(
      { length: req.count },
      () =>
        `${this.origin}/?rid=${encodeURIComponent(l.summary.roomId)}&inv=${fakeInviteToken(l.summary.roomId, exp)}`,
    );
    l.baseline += req.count;
    this.log("invite_list.tokens", "invite_list", listId, null, { count: req.count });
    return { links };
  }

  async deleteInviteList(listId: string): Promise<void> {
    await this.wait();
    this.need("invites.write");
    const l = this.inviteList(listId);
    this.inviteLists.delete(listId);
    this.log("invite_list.delete", "invite_list", listId, l.summary, null);
  }

  async getReport(roomId: string, range: { from?: string; to?: string } = {}): Promise<RoomReport> {
    await this.wait();
    this.need("reports.read");
    const r = this.room(roomId);
    const ran = r.phase === "queue" || r.phase === "paused" || r.phase === "post";
    const minutes = ran
      ? mockReportMinutes(roomId, {
          now: this.now(),
          minutes: roomId === "egypt-morocco" ? 150 : 40,
          outflow: r.draft.outflowPerMin,
          dynamic: r.draft.dynamicOutflow !== null,
        })
      : [];
    const from = range.from ? Date.parse(range.from) : null;
    const to = range.to ? Date.parse(range.to) : null;
    const inRange = minutes.filter((m) => {
      const t = Date.parse(m.minute);
      return (from === null || t >= from) && (to === null || t < to);
    });
    return summarizeMinutes(roomId, inRange, range);
  }

  async getReportCsv(roomId: string): Promise<string> {
    return reportToCsv((await this.getReport(roomId)).minutes);
  }

  async listBackendHealth(): Promise<BackendHealth[]> {
    await this.wait();
    this.need("rooms.read");
    return this.backendHealth.map((b) => ({
      ...b,
      roomIds: [...this.rooms.values()]
        .filter((r) => r.draft.dynamicOutflow?.backend === b.backend)
        .map((r) => r.draft.id),
    }));
  }
}
