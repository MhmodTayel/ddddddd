import type {
  AbuseReport,
  AccessRuleInput,
  AccessRuleRecord,
  AddInviteEntriesRequest,
  AddInviteEntriesResponse,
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
  IntegrationSummary,
  IntegrationVersionSummary,
  InviteListSummary,
  IssueInviteTokensRequest,
  IssueInviteTokensResponse,
  LayoutDetail,
  LayoutDoc,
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
  RoomCommandRequest,
  RoomDetail,
  RoomDraft,
  RoomLive,
  RoomReport,
  RoomStatsPoint,
  RoomSummary,
  RoomVersionSummary,
  RotateReadKeyResponse,
  VisitorCancelRequest,
  VisitorLookup,
} from "@flowgate/protocol";
import { ADMIN_BASE_PATH } from "@flowgate/protocol";
import { AdminApiError, parseProblem } from "./problem.ts";
import {
  extractRepublish,
  REPUBLISH_HEADER,
  type RepublishListener,
  republishes,
} from "./republish.ts";
import type { AdminClient, AuditQuery, ListRoomsQuery, UploadOptions } from "./types.ts";

export interface HttpClientOptions {
  /** Origin of the admin API, e.g. `http://localhost:3300` ("" = same origin). */
  baseUrl: string;
  /** Called on every request: the SSO bearer (may refresh first), or the dev token. */
  getToken: () => string | null | Promise<string | null>;
  /** A 401 came back: the session is gone (App redirects to login). */
  onUnauthenticated?: () => void;
  fetch?: typeof fetch;
}

/** Thrown when an upload is cancelled through its `AbortSignal`. */
const abortError = () => new DOMException("Upload cancelled", "AbortError");

function tryJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Query string from defined values only. Exported for tests. */
export function qs(params: Record<string, string | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, v);
  const s = u.toString();
  return s ? `?${s}` : "";
}

export class HttpAdminClient implements AdminClient {
  private readonly f: typeof fetch;
  private readonly republishListeners = new Set<RepublishListener>();

  constructor(private readonly opts: HttpClientOptions) {
    this.f = opts.fetch ?? ((...a) => fetch(...a));
  }

  private async req<T>(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      headers?: Record<string, string>;
      form?: FormData;
      /** Return the raw body text (CSV downloads). */
      text?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: opts.text ? "text/csv" : "application/json",
      ...opts.headers,
    };
    const token = await this.opts.getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    let body: BodyInit | undefined;
    if (opts.form) body = opts.form;
    else if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    let res: Response;
    try {
      res = await this.f(`${this.opts.baseUrl}${ADMIN_BASE_PATH}${path}`, {
        method,
        headers,
        body,
        signal: opts.signal,
      });
    } catch {
      if (opts.signal?.aborted) throw abortError();
      throw new AdminApiError(0, "INTERNAL", "Network error: the admin API is unreachable");
    }
    const ct = res.headers.get("content-type");
    const text = await res.text();
    let json: unknown = null;
    if (text && !opts.text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      if (res.status === 401) this.opts.onUnauthenticated?.();
      throw parseProblem(res.status, ct, opts.text ? tryJson(text) : json);
    }
    if (republishes(method, path)) this.emitRepublish(res.headers.get(REPUBLISH_HEADER), json);
    return (opts.text ? text : json) as T;
  }

  private emitRepublish(header: string | null, body: unknown): void {
    const r = extractRepublish(header, body);
    if (!r || r.failedRoomIds.length === 0) return;
    for (const l of this.republishListeners) l(r);
  }

  onRepublish = (listener: RepublishListener): (() => void) => {
    this.republishListeners.add(listener);
    return () => this.republishListeners.delete(listener);
  };

  private get = <T>(path: string) => this.req<T>("GET", path);
  private enc = encodeURIComponent;

  me = () => this.get<AdminUser>("/me");

  listRooms = (q: ListRoomsQuery = {}) =>
    this.get<Page<RoomSummary>>(
      `/rooms${qs({
        status: q.status,
        q: q.q,
        cursor: q.cursor,
        missingCaptchaKey: q.missingCaptchaKey ? "true" : undefined,
      })}`,
    );
  createRoom = (draft: RoomDraft) => this.req<RoomDetail>("POST", "/rooms", { body: draft });
  getRoom = (id: string) => this.get<RoomDetail>(`/rooms/${this.enc(id)}`);
  patchRoom = (id: string, patch: Partial<RoomDraft>, revision: number) =>
    this.req<RoomDetail>("PATCH", `/rooms/${this.enc(id)}`, {
      body: patch,
      headers: { "if-match": `"${revision}"` },
    });
  publishRoom = (id: string) =>
    this.req<PublishRoomResponse>("POST", `/rooms/${this.enc(id)}/publish`);
  listRoomVersions = (id: string) =>
    this.get<RoomVersionSummary[]>(`/rooms/${this.enc(id)}/versions`);
  getLive = (id: string) => this.get<RoomLive>(`/rooms/${this.enc(id)}/live`);
  async sendCommand(id: string, req: RoomCommandRequest): Promise<void> {
    await this.req<unknown>("POST", `/rooms/${this.enc(id)}/commands`, { body: req });
  }
  setOutflow = (id: string, req: OutflowRequest) =>
    this.req<PublishRoomResponse>("PUT", `/rooms/${this.enc(id)}/outflow`, { body: req });
  setBroadcast = (id: string, req: BroadcastRequest) =>
    this.req<PublishRoomResponse>("PUT", `/rooms/${this.enc(id)}/broadcast`, { body: req });
  getStats = (id: string, range: { from?: string; to?: string } = {}) =>
    this.get<RoomStatsPoint[]>(
      `/rooms/${this.enc(id)}/stats${qs({ from: range.from, to: range.to })}`,
    );

  listLayouts = (cursor?: string) => this.get<Page<LayoutSummary>>(`/layouts${qs({ cursor })}`);
  listPresets = () => this.get<LayoutPresetSummary[]>("/layout-presets");
  createLayout = (req: CreateLayoutRequest) =>
    this.req<LayoutDetail>("POST", "/layouts", { body: req });
  getLayout = (id: string) => this.get<LayoutDetail>(`/layouts/${this.enc(id)}`);
  putLayoutDraft = (id: string, doc: LayoutDoc) =>
    this.req<LayoutDetail>("PUT", `/layouts/${this.enc(id)}/draft`, { body: doc });
  validateLayout = (id: string, doc?: LayoutDoc) =>
    this.req<LayoutValidationResult>("POST", `/layouts/${this.enc(id)}/validate`, {
      ...(doc ? { body: doc } : {}),
    });
  approveLayout = (id: string) =>
    this.req<LayoutDetail>("POST", `/layouts/${this.enc(id)}/approve`);
  publishLayout = (id: string) =>
    this.req<PublishLayoutResponse>("POST", `/layouts/${this.enc(id)}/publish`);
  listLayoutVersions = (id: string) =>
    this.get<LayoutVersionSummary[]>(`/layouts/${this.enc(id)}/versions`);
  rollbackLayout = (id: string, version: number) =>
    this.req<PublishLayoutResponse>("POST", `/layouts/${this.enc(id)}/rollback/${version}`);

  uploadAsset(file: File, kind: AssetKind, opts: UploadOptions = {}): Promise<AssetUploadResponse> {
    const form = new FormData();
    form.set("kind", kind);
    form.set("file", file);
    // `fetch` cannot report upload progress: use XHR when the caller wants it (browsers only).
    if (opts.onProgress && typeof XMLHttpRequest !== "undefined" && !this.opts.fetch) {
      return this.xhrUpload(form, opts);
    }
    if (opts.signal?.aborted) return Promise.reject(abortError());
    return this.req<AssetUploadResponse>("POST", "/assets", { form, signal: opts.signal });
  }

  private async xhrUpload(form: FormData, opts: UploadOptions): Promise<AssetUploadResponse> {
    const token = await this.opts.getToken();
    return new Promise<AssetUploadResponse>((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open("POST", `${this.opts.baseUrl}${ADMIN_BASE_PATH}/assets`);
      x.setRequestHeader("accept", "application/json");
      if (token) x.setRequestHeader("authorization", `Bearer ${token}`);
      x.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) opts.onProgress?.(e.loaded / e.total);
      };
      x.onerror = () =>
        reject(new AdminApiError(0, "INTERNAL", "Network error: the admin API is unreachable"));
      x.onabort = () => reject(abortError());
      x.onload = () => {
        const body = tryJson(x.responseText);
        if (x.status >= 200 && x.status < 300) {
          opts.onProgress?.(1);
          return resolve(body as AssetUploadResponse);
        }
        if (x.status === 401) this.opts.onUnauthenticated?.();
        reject(parseProblem(x.status, x.getResponseHeader("content-type"), body));
      };
      opts.signal?.addEventListener("abort", () => x.abort(), { once: true });
      x.send(form);
    });
  }
  listAudit = (q: AuditQuery = {}) =>
    this.get<Page<AuditEntry>>(
      `/audit${qs({ entity: q.entity, entityId: q.entityId, cursor: q.cursor })}`,
    );

  listRedisInstances = () => this.get<RedisInstanceSummary[]>("/redis-instances");

  lookupVisitor = (rid: string, qid: string) =>
    this.get<VisitorLookup>(`/rooms/${this.enc(rid)}/visitors/${this.enc(qid)}`);
  cancelVisitor = (rid: string, qid: string, req: VisitorCancelRequest) =>
    this.req<VisitorLookup>("POST", `/rooms/${this.enc(rid)}/visitors/${this.enc(qid)}/cancel`, {
      body: req,
    });

  listIntegrations = () => this.get<IntegrationSummary[]>("/integrations");
  createIntegration = (req: CreateIntegrationRequest) =>
    this.req<CreateIntegrationResponse>("POST", "/integrations", { body: req });
  getIntegration = (id: string) => this.get<IntegrationDetail>(`/integrations/${this.enc(id)}`);
  patchIntegration = (id: string, patch: IntegrationPatch, revision: number) =>
    this.req<IntegrationDetail>("PATCH", `/integrations/${this.enc(id)}`, {
      body: patch,
      headers: { "if-match": `"${revision}"` },
    });
  publishIntegration = (id: string) =>
    this.req<PublishIntegrationResponse>("POST", `/integrations/${this.enc(id)}/publish`);
  rotateReadKey = (id: string) =>
    this.req<RotateReadKeyResponse>("POST", `/integrations/${this.enc(id)}/read-key`);
  listIntegrationVersions = (id: string) =>
    this.get<IntegrationVersionSummary[]>(`/integrations/${this.enc(id)}/versions`);

  listAccessRules = (roomId?: string) =>
    this.get<AccessRuleRecord[]>(`/access-rules${qs({ roomId })}`);
  createAccessRule = (input: AccessRuleInput) =>
    this.req<AccessRuleRecord>("POST", "/access-rules", { body: input });
  updateAccessRule = (id: string, input: AccessRuleInput, revision: number) =>
    this.req<AccessRuleRecord>("PUT", `/access-rules/${this.enc(id)}`, {
      body: input,
      headers: { "if-match": `"${revision}"` },
    });
  async deleteAccessRule(id: string, revision: number): Promise<void> {
    await this.req<unknown>("DELETE", `/access-rules/${this.enc(id)}`, {
      headers: { "if-match": `"${revision}"` },
    });
  }
  getAbuse = (roomId: string, range: { from?: string; to?: string } = {}) =>
    this.get<AbuseReport>(
      `/rooms/${this.enc(roomId)}/abuse${qs({ from: range.from, to: range.to })}`,
    );

  listInviteLists = (roomId: string) =>
    this.get<InviteListSummary[]>(`/rooms/${this.enc(roomId)}/invite-lists`);
  createInviteList = (roomId: string, req: CreateInviteListRequest) =>
    this.req<InviteListSummary>("POST", `/rooms/${this.enc(roomId)}/invite-lists`, { body: req });
  addInviteEntries = (listId: string, req: AddInviteEntriesRequest) =>
    this.req<AddInviteEntriesResponse>("POST", `/invite-lists/${this.enc(listId)}/entries`, {
      body: req,
    });
  issueInviteTokens = (listId: string, req: IssueInviteTokensRequest) =>
    this.req<IssueInviteTokensResponse>("POST", `/invite-lists/${this.enc(listId)}/tokens`, {
      body: req,
    });
  async deleteInviteList(listId: string): Promise<void> {
    await this.req<unknown>("DELETE", `/invite-lists/${this.enc(listId)}`);
  }
  getReport = (roomId: string, range: { from?: string; to?: string } = {}) =>
    this.get<RoomReport>(
      `/rooms/${this.enc(roomId)}/report${qs({ from: range.from, to: range.to })}`,
    );
  getReportCsv = (roomId: string) =>
    this.req<string>("GET", `/rooms/${this.enc(roomId)}/report.csv`, { text: true });
  listBackendHealth = () => this.get<BackendHealth[]>("/backend-health");
}
