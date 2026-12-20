import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  getIntegration,
  type IntegrationRecord,
  type IntegrationUpdate,
  insertIntegrationIfAbsent,
  listIntegrations,
  PublishError,
  publishIntegration,
  setIntegrationReadKeyHash,
  updateIntegration,
  writeAudit,
} from "@flowgate/db";
import type {
  CreateIntegrationResponse,
  IntegrationConfigSnapshot,
  IntegrationDetail,
  IntegrationRule,
  IntegrationSummary,
  IntegrationVersionSummary,
  PublishIntegrationResponse,
  RotateReadKeyResponse,
  ValidationIssue,
} from "@flowgate/protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import type { AdminConfig } from "../config.ts";
import { AdminError, issue, validationFailed } from "../errors.ts";
import { CONFIG, POOL } from "../tokens.ts";
import { inTx, parseIfMatch } from "../util.ts";
import {
  checkCookieDomain,
  checkQueueBaseUrl,
  checkRules,
  INTEGRATION_ID_RE,
  KID_RE,
  referencedLayouts,
  referencedRooms,
} from "./validate.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

interface Published {
  version: number;
  publishedAt: Date;
  snapshot: IntegrationConfigSnapshot;
}

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const newReadKey = () => randomBytes(32).toString("base64url");

/** The snapshot-relevant part of an integration differs from the published snapshot. */
function isDirty(i: IntegrationRecord, pub: Published | null): boolean {
  if (!pub) return true;
  const s = pub.snapshot;
  if (s.queueBaseUrl !== i.queueBaseUrl || !isDeepStrictEqual(s.rules, i.rules)) return true;
  return Object.values(s.rooms).some((r) => r.cookieDomain !== i.cookieDomain);
}

@Injectable()
export class IntegrationsService {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AdminConfig,
  ) {}

  // ---------- reads ----------
  private async load(iid: string, db: Pool | PoolClient = this.pool, lock = false) {
    const row = await getIntegration(db, iid, lock);
    if (!row || row.tenantId !== this.cfg.tenantId)
      throw new AdminError("NOT_FOUND", `integration ${iid} not found`);
    return row;
  }

  private async latest(iid: string): Promise<Published | null> {
    const { rows } = await this.pool.query(
      `SELECT version, published_at, snapshot FROM integration_config_version
        WHERE integration_id = $1 ORDER BY version DESC LIMIT 1`,
      [iid],
    );
    return rows[0]
      ? {
          version: rows[0].version,
          publishedAt: rows[0].published_at,
          snapshot: rows[0].snapshot as IntegrationConfigSnapshot,
        }
      : null;
  }

  private summary(i: IntegrationRecord, pub: Published | null): IntegrationSummary {
    return {
      id: i.id,
      name: i.name,
      hmacKid: i.hmacKid,
      queueBaseUrl: i.queueBaseUrl,
      publishedVersion: pub?.version ?? null,
      publishedAt: pub ? pub.publishedAt.toISOString() : null,
      dirty: isDirty(i, pub),
      ruleCount: i.rules.length,
    };
  }

  private detail(i: IntegrationRecord, pub: Published | null): IntegrationDetail {
    return {
      ...this.summary(i, pub),
      cookieDomain: i.cookieDomain,
      rules: i.rules,
      revision: i.revision,
      updatedAt: i.updatedAt.toISOString(),
      updatedBy: i.updatedBy ?? "system",
    };
  }

  async list(): Promise<IntegrationSummary[]> {
    const rows = await listIntegrations(this.pool, this.cfg.tenantId);
    const { rows: vs } = await this.pool.query(
      `SELECT DISTINCT ON (integration_id) integration_id, version, published_at, snapshot
         FROM integration_config_version WHERE integration_id = ANY($1)
        ORDER BY integration_id, version DESC`,
      [rows.map((r) => r.id)],
    );
    const pubs = new Map<string, Published>(
      vs.map((v) => [
        v.integration_id as string,
        { version: v.version, publishedAt: v.published_at, snapshot: v.snapshot },
      ]),
    );
    return rows.map((r) => this.summary(r, pubs.get(r.id) ?? null));
  }

  async get(iid: string): Promise<IntegrationDetail> {
    return this.detail(await this.load(iid), await this.latest(iid));
  }

  async versions(iid: string): Promise<IntegrationVersionSummary[]> {
    await this.load(iid);
    const { rows } = await this.pool.query(
      `SELECT version, hash, published_at, published_by FROM integration_config_version
        WHERE integration_id = $1 ORDER BY version DESC`,
      [iid],
    );
    return rows.map((r) => ({
      version: r.version,
      hash: r.hash,
      publishedAt: (r.published_at as Date).toISOString(),
      publishedBy: r.published_by,
    }));
  }

  // ---------- validation ----------
  /** Rooms and layouts referenced by the rules must exist in this tenant. */
  private async checkReferences(rules: IntegrationRule[]): Promise<ValidationIssue[]> {
    const out: ValidationIssue[] = [];
    const rooms = referencedRooms(rules);
    if (rooms.length > 0) {
      const { rows } = await this.pool.query(
        "SELECT id FROM room WHERE id = ANY($1) AND tenant_id = $2",
        [rooms, this.cfg.tenantId],
      );
      const found = new Set(rows.map((r) => r.id as string));
      for (const [i, r] of rules.entries())
        if (!found.has(r.action.rid))
          out.push(
            issue(`rules[${i}].action.rid`, "unknown_room", `room ${r.action.rid} does not exist`),
          );
    }
    const layouts = referencedLayouts(rules);
    if (layouts.length > 0) {
      const { rows } = await this.pool.query(
        "SELECT id FROM layout WHERE id = ANY($1) AND tenant_id = $2",
        [layouts, this.cfg.tenantId],
      );
      const found = new Set(rows.map((r) => r.id as string));
      for (const [i, r] of rules.entries())
        if (r.action.layoutId && !found.has(r.action.layoutId))
          out.push(
            issue(
              `rules[${i}].action.layoutId`,
              "unknown_layout",
              `layout ${r.action.layoutId} does not exist`,
            ),
          );
    }
    return out;
  }

  private checkName(v: unknown): string | null {
    return typeof v === "string" && v.trim() !== "" && v.length <= 120 ? null : "1..120 chars";
  }

  // ---------- writes ----------
  async create(input: unknown, actor: string): Promise<CreateIntegrationResponse> {
    const b = isObj(input) ? input : {};
    const issues: ValidationIssue[] = [];
    if (!isObj(input)) issues.push(issue("", "type", "body must be a JSON object"));
    const known = ["id", "name", "hmacKid", "queueBaseUrl", "cookieDomain"];
    for (const k of Object.keys(b))
      if (!known.includes(k)) issues.push(issue(k, "unknown_field", "unknown field"));
    if (typeof b.id !== "string" || !INTEGRATION_ID_RE.test(b.id))
      issues.push(issue("id", "invalid", "must match ^[a-z0-9][a-z0-9-]{1,62}$"));
    const nameErr = this.checkName(b.name);
    if (nameErr) issues.push(issue("name", "invalid", nameErr));
    if (typeof b.hmacKid !== "string" || !KID_RE.test(b.hmacKid))
      issues.push(issue("hmacKid", "invalid", "must match ^[A-Za-z0-9_-]{1,64}$"));
    const urlErr = checkQueueBaseUrl(b.queueBaseUrl, this.cfg.nodeEnv);
    if (urlErr) issues.push(issue("queueBaseUrl", "invalid", urlErr));
    const cookieDomain = b.cookieDomain ?? null;
    const cdErr = checkCookieDomain(cookieDomain);
    if (cdErr) issues.push(issue("cookieDomain", "invalid", cdErr));
    if (issues.length > 0) throw validationFailed(issues);

    const readKey = newReadKey();
    const id = b.id as string;
    await inTx(this.pool, async (c) => {
      const created = await insertIntegrationIfAbsent(c, {
        id,
        tenantId: this.cfg.tenantId,
        name: (b.name as string).trim(),
        hmacKid: b.hmacKid as string,
        readKeyHash: sha256Hex(readKey),
        rules: [],
        queueBaseUrl: b.queueBaseUrl as string,
        cookieDomain: cookieDomain as string | null,
        updatedBy: actor,
      });
      if (!created) throw new AdminError("CONFLICT", `integration ${id} already exists`);
      await writeAudit(c, {
        actor,
        action: "integration.create",
        entity: "integration",
        entityId: id,
        after: {
          name: b.name,
          hmacKid: b.hmacKid,
          queueBaseUrl: b.queueBaseUrl,
          cookieDomain,
        },
      });
    });
    return { integration: await this.get(id), readKey };
  }

  async patch(
    iid: string,
    input: unknown,
    ifMatch: string | undefined,
    actor: string,
  ): Promise<IntegrationDetail> {
    const expected = parseIfMatch(ifMatch);
    if (expected === null)
      throw new AdminError("PRECONDITION_REQUIRED", 'If-Match: "<revision>" is required');
    const update = await this.validatePatch(input);
    await inTx(this.pool, async (c) => {
      const cur = await this.load(iid, c, true);
      if (cur.revision !== expected)
        throw new AdminError("CONFLICT", `stale revision: current is ${cur.revision}`);
      const rev = await updateIntegration(c, iid, update, actor, expected);
      if (rev === null) throw new AdminError("CONFLICT", "stale revision");
      await writeAudit(c, {
        actor,
        action: "integration.update",
        entity: "integration",
        entityId: iid,
        before: this.editable(cur),
        after: { ...this.editable(cur), ...update },
      });
    });
    return this.get(iid);
  }

  private editable(i: IntegrationRecord): Obj {
    return {
      name: i.name,
      hmacKid: i.hmacKid,
      queueBaseUrl: i.queueBaseUrl,
      cookieDomain: i.cookieDomain,
      rules: i.rules,
    };
  }

  private async validatePatch(input: unknown): Promise<IntegrationUpdate> {
    if (!isObj(input)) throw validationFailed([issue("", "type", "body must be a JSON object")]);
    const issues: ValidationIssue[] = [];
    const out: IntegrationUpdate = {};
    for (const k of Object.keys(input))
      if (!["name", "hmacKid", "queueBaseUrl", "cookieDomain", "rules"].includes(k))
        issues.push(issue(k, "unknown_field", "unknown field"));
    if ("name" in input) {
      const e = this.checkName(input.name);
      if (e) issues.push(issue("name", "invalid", e));
      else out.name = (input.name as string).trim();
    }
    if ("hmacKid" in input) {
      if (typeof input.hmacKid !== "string" || !KID_RE.test(input.hmacKid))
        issues.push(issue("hmacKid", "invalid", "must match ^[A-Za-z0-9_-]{1,64}$"));
      else out.hmacKid = input.hmacKid;
    }
    if ("queueBaseUrl" in input) {
      const e =
        input.queueBaseUrl === null
          ? null
          : checkQueueBaseUrl(input.queueBaseUrl, this.cfg.nodeEnv);
      if (e) issues.push(issue("queueBaseUrl", "invalid", e));
      else out.queueBaseUrl = input.queueBaseUrl as string | null;
    }
    if ("cookieDomain" in input) {
      const e = checkCookieDomain(input.cookieDomain);
      if (e) issues.push(issue("cookieDomain", "invalid", e));
      else out.cookieDomain = input.cookieDomain as string | null;
    }
    if ("rules" in input) {
      const shape = checkRules(input.rules);
      issues.push(...shape);
      if (shape.length === 0) {
        out.rules = input.rules as IntegrationRule[];
        issues.push(...(await this.checkReferences(out.rules)));
      }
    }
    if (issues.length > 0) throw validationFailed(issues);
    return out;
  }

  async publish(iid: string, actor: string): Promise<PublishIntegrationResponse> {
    await this.load(iid);
    const keyring = this.cfg.snapshotKeyring;
    if (!keyring) throw new AdminError("INTERNAL", "FLOWGATE_KEYS_SNAPSHOT is not configured");
    try {
      const r = await publishIntegration(this.pool, iid, actor, keyring);
      return { version: r.version, hash: r.hash };
    } catch (err) {
      if (err instanceof PublishError) {
        if (err.code === "INTEGRATION_NOT_FOUND") throw new AdminError("NOT_FOUND", err.message);
        throw validationFailed([issue("", "publish", err.message)]);
      }
      throw err;
    }
  }

  async rotateReadKey(iid: string, actor: string): Promise<RotateReadKeyResponse> {
    await this.load(iid);
    const readKey = newReadKey();
    await inTx(this.pool, async (c) => {
      await setIntegrationReadKeyHash(c, iid, sha256Hex(readKey), actor);
      await writeAudit(c, {
        actor,
        action: "integration.readkey.rotate",
        entity: "integration",
        entityId: iid,
      });
    });
    return { readKey };
  }
}
