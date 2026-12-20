import { PRESETS, withAssetOrigin } from "@flowgate/layout-presets";
import type {
  AdminPermission,
  AdminUser,
  AssetKind,
  AssetUploadResponse,
  AuditEntry,
  BroadcastRequest,
  CreateLayoutRequest,
  LayoutDetail,
  LayoutDoc,
  LayoutMode,
  LayoutPresetSummary,
  LayoutSummary,
  LayoutValidationResult,
  LayoutVersionSummary,
  OutflowRequest,
  Page,
  PublishLayoutResponse,
  PublishRoomResponse,
  RoomCommand,
  RoomCommandRequest,
  RoomDetail,
  RoomDraft,
  RoomLive,
  RoomPhase,
  RoomStatsPoint,
  RoomSummary,
  RoomVersionSummary,
  SlotName,
  ValidationIssue,
} from "@flowgate/protocol";
import { can } from "@flowgate/protocol";
import { buildPatch, validateRoomDraft } from "../forms/roomForm.ts";
import { hasErrors, localIssues } from "../layout/draft.ts";
import { ROLE_SETS, seedAudit, seedRooms } from "./mockData.ts";
import { AdminApiError } from "./problem.ts";
import type { AdminClient, AuditQuery, ListRoomsQuery } from "./types.ts";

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
  private seq = 100;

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
      });
    }
    this.liveStart.set("egypt-morocco", t);
    this.seedLayouts(t);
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
    const issues = validateRoomDraft(draft, { isNew: true });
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
    if (revision !== r.revision) {
      throw new AdminApiError(
        409,
        "CONFLICT",
        `This room was changed by ${r.updatedBy} (revision ${r.revision}). Reload to see their changes.`,
      );
    }
    const next = { ...r.draft, ...patch, id: r.draft.id };
    const issues = validateRoomDraft(next);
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

  private pushVersion(r: RoomRec): PublishRoomResponse {
    this.need("rooms.publish");
    const version = (r.version ?? 0) + 1;
    r.version = version;
    r.published = structuredClone(r.draft);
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

  async uploadAsset(file: File, kind: AssetKind): Promise<AssetUploadResponse> {
    await this.wait();
    this.need("assets.write");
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
}
