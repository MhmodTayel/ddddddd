import type {
  AdminUser,
  AssetKind,
  AssetUploadResponse,
  AuditEntry,
  BroadcastRequest,
  CreateLayoutRequest,
  LayoutDetail,
  LayoutDoc,
  LayoutPresetSummary,
  LayoutSummary,
  LayoutValidationResult,
  LayoutVersionSummary,
  OutflowRequest,
  Page,
  PublishLayoutResponse,
  PublishRoomResponse,
  RoomCommandRequest,
  RoomDetail,
  RoomDraft,
  RoomLive,
  RoomStatsPoint,
  RoomSummary,
  RoomVersionSummary,
} from "@flowgate/protocol";
import { ADMIN_BASE_PATH } from "@flowgate/protocol";
import { AdminApiError, parseProblem } from "./problem.ts";
import type { AdminClient, AuditQuery, ListRoomsQuery } from "./types.ts";

export interface HttpClientOptions {
  /** Origin of the admin API, e.g. `http://localhost:3300` ("" = same origin). */
  baseUrl: string;
  /** Called on every request: login token, or the dev token. */
  getToken: () => string | null;
  fetch?: typeof fetch;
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

  constructor(private readonly opts: HttpClientOptions) {
    this.f = opts.fetch ?? ((...a) => fetch(...a));
  }

  private async req<T>(
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; form?: FormData } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
    const token = this.opts.getToken();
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
      });
    } catch {
      throw new AdminApiError(0, "INTERNAL", "Network error: the admin API is unreachable");
    }
    const ct = res.headers.get("content-type");
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) throw parseProblem(res.status, ct, json);
    return json as T;
  }

  private get = <T>(path: string) => this.req<T>("GET", path);
  private enc = encodeURIComponent;

  me = () => this.get<AdminUser>("/me");

  listRooms = (q: ListRoomsQuery = {}) =>
    this.get<Page<RoomSummary>>(`/rooms${qs({ status: q.status, q: q.q, cursor: q.cursor })}`);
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

  uploadAsset(file: File, kind: AssetKind): Promise<AssetUploadResponse> {
    const form = new FormData();
    form.set("kind", kind);
    form.set("file", file);
    return this.req<AssetUploadResponse>("POST", "/assets", { form });
  }
  listAudit = (q: AuditQuery = {}) =>
    this.get<Page<AuditEntry>>(
      `/audit${qs({ entity: q.entity, entityId: q.entityId, cursor: q.cursor })}`,
    );
}
