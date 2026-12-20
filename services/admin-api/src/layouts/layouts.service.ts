import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { getLayoutVersion, insertAsset, insertLayoutVersion, writeAudit } from "@flowgate/db";
import {
  ASSET_MANIFEST,
  getPreset,
  PRESET_ASSET_BASE,
  PRESETS,
  withAssetOrigin,
} from "@flowgate/layout-presets";
import { validateLayout } from "@flowgate/layout-service";
import {
  type CreateLayoutRequest,
  LAYOUT_LIMITS,
  type LayoutDetail,
  type LayoutDoc,
  type LayoutMode,
  type LayoutPresetSummary,
  type LayoutSummary,
  type LayoutValidationResult,
  type LayoutVersionSummary,
  type Page,
  type PublishLayoutResponse,
  type RepublishResult,
  type ValidationIssue,
} from "@flowgate/protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import type { Logger } from "pino";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { RoomPublisher } from "../rooms/publisher.ts";
import { ObjectStore } from "../storage.ts";
import { CONFIG, LOGGER, POOL } from "../tokens.ts";
import { decodeCursor, encodeCursor, inTx, PAGE_SIZE, type WithRepublish } from "../util.ts";
import { defaultLayout } from "./defaults.ts";

// biome-ignore lint/suspicious/noExplicitAny: raw pg row
type Raw = Record<string, any>;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const MODES: readonly LayoutMode[] = ["theme", "blocks", "html"];
const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

const PRESET_ASSETS_DIR =
  process.env.PRESET_ASSETS_DIR ??
  fileURLToPath(new URL("../../../../packages/layout-presets/assets/", import.meta.url));

/** Quick structural check of a draft (the full check is `validateLayout` at validate/publish). */
export function checkDraftShape(doc: unknown): ValidationIssue[] {
  if (!isObj(doc)) return [issue("", "type", "draft must be a JSON object")];
  const out: ValidationIssue[] = [];
  if (doc.schema !== 1) out.push(issue("schema", "invalid", "schema must be 1"));
  if (typeof doc.mode !== "string" || !(MODES as readonly string[]).includes(doc.mode))
    out.push(issue("mode", "invalid", "theme | blocks | html"));
  if (doc.defaultLocale !== "en" && doc.defaultLocale !== "ar")
    out.push(issue("defaultLocale", "invalid", "en | ar"));
  if (!Array.isArray(doc.locales) || doc.locales.length === 0)
    out.push(issue("locales", "invalid", "non-empty array of en | ar"));
  for (const k of ["theme", "branding", "copy"] as const)
    if (!isObj(doc[k])) out.push(issue(k, "invalid", "must be an object"));
  if (doc.mode === "blocks") {
    const p = doc.page;
    if (
      !isObj(p) ||
      !(["header", "main", "aside", "footer"] as const).every((r) => Array.isArray(p[r]))
    )
      out.push(issue("page", "invalid", "blocks mode needs page {header, main, aside, footer}"));
  }
  if (doc.mode === "html" && !(isObj(doc.template) && isObj(doc.template.html)))
    out.push(issue("template", "invalid", "html mode needs template {html, css, slots}"));
  if (Buffer.byteLength(JSON.stringify(doc)) > LAYOUT_LIMITS.docBytes)
    out.push(issue("", "too_large", `document exceeds ${LAYOUT_LIMITS.docBytes} bytes`));
  return out;
}

@Injectable()
export class LayoutsService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
    @Inject(ObjectStore) private readonly store: ObjectStore,
    @Inject(RoomPublisher) private readonly publisher: RoomPublisher,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private policy() {
    return { assetOrigin: this.cfg.assetsBaseUrl, allowedLinkHosts: this.cfg.allowedLinkHosts };
  }

  // ---------- presets ----------
  presets(): LayoutPresetSummary[] {
    return PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      tags: p.tags,
      mode: p.mode,
      thumbnailUrl: withAssetOrigin(p.thumbnail, `${this.cfg.assetsBaseUrl}/presets`),
    }));
  }

  /** Uploads the preset thumbnails to `presets/thumbnails/` (idempotent, run at boot). */
  async seedPresetThumbnails(): Promise<void> {
    for (const p of PRESETS) {
      const key = `presets/thumbnails/${p.id}.webp`;
      if (await this.store.exists(key)) continue;
      try {
        const bytes = await readFile(`${PRESET_ASSETS_DIR}thumbnails/${p.id}.webp`);
        await this.store.put(key, bytes, "image/webp");
      } catch (err) {
        this.log.warn({ err, preset: p.id }, "could not seed preset thumbnail");
      }
    }
  }

  /** Copies the preset's assets into the tenant library and rewrites the doc's URLs. */
  private async docFromPreset(presetId: string, layoutId: string, name: string, actor: string) {
    const preset = getPreset(presetId);
    if (!preset) throw validationFailed([issue("presetId", "unknown", `no preset ${presetId}`)]);
    let json = JSON.stringify(preset.doc);
    const idBySha = new Map<string, string>();
    for (const entry of Object.values(ASSET_MANIFEST)) {
      const from = `${PRESET_ASSET_BASE}/${entry.file}`;
      if (!json.includes(from)) continue;
      const bytes = await readFile(`${PRESET_ASSETS_DIR}${entry.file}`);
      if (sha256(bytes) !== entry.sha256)
        throw new AdminError("INTERNAL", `preset asset ${entry.file} does not match its manifest`);
      const objectKey = `assets/${entry.sha256}.webp`;
      await this.store.put(objectKey, bytes, "image/webp");
      const id = await insertAsset(this.pool, {
        id: `ast-${randomUUID()}`,
        tenantId: this.cfg.tenantId,
        sha256: entry.sha256,
        mime: "image/webp",
        bytes: bytes.byteLength,
        width: entry.width,
        height: entry.height,
        objectKey,
        originalName: entry.file,
        uploadedBy: actor,
      });
      idBySha.set(entry.sha256, id);
      json = json.split(from).join(`${this.cfg.assetsBaseUrl}/${objectKey}`);
    }
    const doc = withAssetOrigin(JSON.parse(json) as LayoutDoc, this.cfg.assetsBaseUrl);
    const fixIds = (v: unknown): void => {
      if (Array.isArray(v)) {
        for (const x of v) fixIds(x);
        return;
      }
      if (!isObj(v)) return;
      if (typeof v.sha256 === "string" && idBySha.has(v.sha256)) v.id = idBySha.get(v.sha256);
      for (const x of Object.values(v)) fixIds(x);
    };
    fixIds(doc);
    return { ...doc, layoutId, name, version: 0, publishedAt: new Date(0).toISOString() };
  }

  // ---------- reads ----------
  private async loadRow(id: string): Promise<Raw> {
    const { rows } = await this.pool.query(
      "SELECT * FROM layout WHERE id = $1 AND tenant_id = $2",
      [id, this.cfg.tenantId],
    );
    if (!rows[0]) throw new AdminError("NOT_FOUND", `layout ${id} not found`);
    return rows[0];
  }

  private summary(x: Raw): LayoutSummary {
    return {
      id: x.id,
      name: x.name,
      mode: x.mode,
      presetId: x.preset_id,
      publishedVersion: x.published_version,
      draftUpdatedAt: (x.draft_updated_at as Date).toISOString(),
      draftUpdatedBy: x.draft_updated_by,
    };
  }

  private detail(x: Raw): LayoutDetail {
    return {
      ...this.summary(x),
      draft: x.draft as LayoutDoc,
      needsApproval: x.mode === "html" && !x.approved_by,
      approvedBy: x.approved_by,
    };
  }

  async get(id: string): Promise<LayoutDetail> {
    return this.detail(await this.loadRow(id));
  }

  async list(cursor?: string): Promise<Page<LayoutSummary>> {
    const cur = decodeCursor<{ id: string }>(cursor);
    const { rows } = await this.pool.query(
      `SELECT * FROM layout WHERE tenant_id = $1 AND ($2::text IS NULL OR id > $2)
        ORDER BY id LIMIT $3`,
      [this.cfg.tenantId, cur?.id ?? null, PAGE_SIZE + 1],
    );
    const slice = rows.slice(0, PAGE_SIZE);
    const last = slice[slice.length - 1];
    return {
      items: slice.map((r) => this.summary(r)),
      nextCursor: rows.length > PAGE_SIZE && last ? encodeCursor({ id: last.id }) : null,
    };
  }

  // ---------- writes ----------
  async create(input: unknown, actor: string): Promise<LayoutDetail> {
    const b = isObj(input) ? (input as unknown as Partial<CreateLayoutRequest>) : {};
    const issues: ValidationIssue[] = [];
    if (typeof b.name !== "string" || b.name.trim() === "" || b.name.length > 120)
      issues.push(issue("name", "invalid", "required, up to 120 chars"));
    if (b.presetId !== undefined && typeof b.presetId !== "string")
      issues.push(issue("presetId", "invalid", "must be a string"));
    if (b.mode !== undefined && !MODES.includes(b.mode))
      issues.push(issue("mode", "invalid", "theme | blocks | html"));
    if (issues.length > 0) throw validationFailed(issues);
    const name = (b.name as string).trim();
    const id = `lay-${randomBytes(5).toString("hex")}`;
    const doc = b.presetId
      ? await this.docFromPreset(b.presetId, id, name, actor)
      : defaultLayout(b.mode ?? "theme", id, name);
    await inTx(this.pool, async (c) => {
      await c.query(
        `INSERT INTO layout (id, tenant_id, name, mode, preset_id, draft, draft_updated_by, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$7)`,
        [id, this.cfg.tenantId, name, doc.mode, b.presetId ?? null, JSON.stringify(doc), actor],
      );
      await writeAudit(c, {
        actor,
        action: "layout.create",
        entity: "layout",
        entityId: id,
        after: { name, mode: doc.mode, presetId: b.presetId ?? null },
      });
    });
    return this.get(id);
  }

  async putDraft(id: string, input: unknown, actor: string): Promise<LayoutDetail> {
    const shape = checkDraftShape(input);
    if (shape.length > 0) throw validationFailed(shape);
    const doc = { ...(input as LayoutDoc), layoutId: id };
    await inTx(this.pool, async (c) => {
      const { rows } = await c.query(
        "SELECT * FROM layout WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
        [id, this.cfg.tenantId],
      );
      const cur = rows[0];
      if (!cur) throw new AdminError("NOT_FOUND", `layout ${id} not found`);
      const name = typeof doc.name === "string" && doc.name.trim() ? doc.name.trim() : cur.name;
      await c.query(
        `UPDATE layout SET draft = $2::jsonb, mode = $3, name = $4, draft_updated_by = $5,
                draft_updated_at = now(), revision = revision + 1, approved_by = NULL WHERE id = $1`,
        [id, JSON.stringify(doc), doc.mode, name, actor],
      );
      await writeAudit(c, {
        actor,
        action: "layout.draft.update",
        entity: "layout",
        entityId: id,
        before: { revision: cur.revision, approvedBy: cur.approved_by, mode: cur.mode },
        after: { revision: cur.revision + 1, mode: doc.mode },
      });
    });
    return this.get(id);
  }

  async validate(id: string, body: unknown): Promise<LayoutValidationResult> {
    const row = await this.loadRow(id);
    const input = isObj(body) && Object.keys(body).length > 0 ? body : row.draft;
    return validateLayout(input, this.policy());
  }

  async approve(id: string, actor: string): Promise<LayoutDetail> {
    await inTx(this.pool, async (c) => {
      const { rows } = await c.query(
        "SELECT * FROM layout WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
        [id, this.cfg.tenantId],
      );
      const cur = rows[0];
      if (!cur) throw new AdminError("NOT_FOUND", `layout ${id} not found`);
      if (cur.mode !== "html")
        throw new AdminError("CONFLICT", "only html-mode layouts need approval");
      if (cur.draft_updated_by === actor)
        throw new AdminError("FORBIDDEN", "the approver must differ from the draft's author");
      await c.query("UPDATE layout SET approved_by = $2 WHERE id = $1", [id, actor]);
      await writeAudit(c, {
        actor,
        action: "layout.approve",
        entity: "layout",
        entityId: id,
        before: { approvedBy: cur.approved_by },
        after: { approvedBy: actor, draftRevision: cur.revision, draftBy: cur.draft_updated_by },
      });
    });
    return this.get(id);
  }

  async versions(id: string): Promise<LayoutVersionSummary[]> {
    await this.loadRow(id);
    const { rows } = await this.pool.query(
      `SELECT version, hash, published_at, published_by, approved_by FROM layout_version
        WHERE layout_id = $1 ORDER BY version DESC`,
      [id],
    );
    return rows.map((r) => ({
      version: r.version,
      hash: r.hash,
      publishedAt: (r.published_at as Date).toISOString(),
      publishedBy: r.published_by,
      approvedBy: r.approved_by,
    }));
  }

  // ---------- publish / rollback ----------
  async publish(id: string, actor: string): Promise<WithRepublish<PublishLayoutResponse>> {
    const row = await this.loadRow(id);
    const result = validateLayout(row.draft, this.policy());
    const errors = result.issues.filter((i) => i.severity === "error");
    if (errors.length > 0 || !result.ok || !result.doc)
      throw new AdminError("VALIDATION_FAILED", "layout failed validation", result.issues);
    if (row.mode === "html" && !row.approved_by)
      throw new AdminError(
        "CONFLICT",
        "html layouts need a second person's approval before publishing",
      );
    return this.publishDoc(
      id,
      result.doc,
      row.approved_by ?? null,
      actor,
      "layout.publish",
      row.revision,
    );
  }

  async rollback(
    id: string,
    versionParam: string,
    actor: string,
  ): Promise<WithRepublish<PublishLayoutResponse>> {
    const version = Number(versionParam);
    if (!Number.isInteger(version) || version < 1)
      throw validationFailed([issue("version", "invalid", "positive integer")]);
    await this.loadRow(id);
    const old = await getLayoutVersion(this.pool, id, version);
    if (!old) throw new AdminError("NOT_FOUND", `layout ${id} has no version ${version}`);
    return this.publishDoc(
      id,
      old.doc as LayoutDoc,
      old.approvedBy,
      actor,
      "layout.rollback",
      null,
      version,
    );
  }

  private async publishDoc(
    id: string,
    sanitized: LayoutDoc,
    approvedBy: string | null,
    actor: string,
    action: string,
    expectRevision: number | null,
    rolledBackTo?: number,
  ): Promise<WithRepublish<PublishLayoutResponse>> {
    const done = await inTx(this.pool, async (c) => {
      const { rows } = await c.query(
        "SELECT revision, published_version FROM layout WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (expectRevision !== null && rows[0].revision !== expectRevision)
        throw new AdminError("CONFLICT", "the draft changed while publishing; retry");
      const { rows: vr } = await c.query(
        "SELECT COALESCE(MAX(version), 0) AS v FROM layout_version WHERE layout_id = $1",
        [id],
      );
      const version = Number(vr[0].v) + 1;
      const doc: LayoutDoc = {
        ...sanitized,
        layoutId: id,
        version,
        publishedAt: new Date().toISOString(),
      };
      const json = JSON.stringify(doc);
      const hash = sha256(json);
      const objectKey = `layouts/${id}/${version}.json`;
      await insertLayoutVersion(c, {
        layoutId: id,
        version,
        doc,
        hash,
        objectKey,
        publishedBy: actor,
        approvedBy,
      });
      await writeAudit(c, {
        actor,
        action,
        entity: "layout",
        entityId: id,
        before: { publishedVersion: rows[0].published_version },
        after: { version, hash, approvedBy, ...(rolledBackTo ? { rolledBackTo } : {}) },
      });
      // Inside the transaction: if the object cannot be stored, nothing is published.
      await this.store.put(objectKey, json, "application/json");
      return { version, objectKey };
    });
    const republish = await this.republishRooms(id, done.version, actor);
    return {
      value: {
        version: done.version,
        layoutRef: `${id}@${done.version}`,
        url: `${this.cfg.assetsBaseUrl}/${done.objectKey}`,
      },
      republish,
    };
  }

  /**
   * Moves every published room that uses this layout to the new `layoutRef`. A room whose publish
   * fails, or whose new version is not yet in Redis, is reported in `failedRoomIds` and retried in
   * the background (review #117); the layout version itself stays published.
   */
  private async republishRooms(
    layoutId: string,
    version: number,
    actor: string,
  ): Promise<RepublishResult> {
    const { rows } = await this.pool.query(
      "SELECT id FROM room WHERE layout_id = $1 AND tenant_id = $2 AND status = 'published' ORDER BY id",
      [layoutId, this.cfg.tenantId],
    );
    const out: RepublishResult = { republishedRoomIds: [], failedRoomIds: [] };
    for (const r of rows) {
      const rid = r.id as string;
      const publish = () =>
        this.publisher.publishPatched(rid, actor, "room.layout_republish", {
          layoutRef: `${layoutId}@${version}`,
        });
      try {
        // publishPatched schedules the Redis push retry itself when the push fails.
        (await publish()).redisPushed
          ? out.republishedRoomIds.push(rid)
          : out.failedRoomIds.push(rid);
      } catch (err) {
        out.failedRoomIds.push(rid);
        this.log.error(
          { err, rid, layoutId, version },
          "room republish after layout publish failed; retrying in the background",
        );
        this.publisher.retryInBackground(`layout ${layoutId}@${version} ${rid}`, async () => {
          await publish();
          return true;
        });
      }
    }
    return out;
  }
}
