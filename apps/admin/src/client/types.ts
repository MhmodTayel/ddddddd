import type {
  AbuseReport,
  AccessRuleInput,
  AccessRuleRecord,
  AdminUser,
  AssetKind,
  AssetUploadResponse,
  AuditEntry,
  BroadcastRequest,
  CreateIntegrationRequest,
  CreateIntegrationResponse,
  CreateLayoutRequest,
  IntegrationDetail,
  IntegrationPatch,
  IntegrationSummary,
  IntegrationVersionSummary,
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
  RoomCommandRequest,
  RoomDetail,
  RoomDraft,
  RoomLive,
  RoomStatsPoint,
  RoomStatus,
  RoomSummary,
  RoomVersionSummary,
  RotateReadKeyResponse,
  VisitorCancelRequest,
  VisitorLookup,
} from "@flowgate/protocol";

export interface ListRoomsQuery {
  status?: RoomStatus;
  q?: string;
  cursor?: string;
}
export interface AuditQuery {
  entity?: string;
  entityId?: string;
  cursor?: string;
}

/** One method per `admin.ts` endpoint. Implemented by `HttpAdminClient` and `MockAdminClient`. */
export interface AdminClient {
  me(): Promise<AdminUser>;

  listRooms(q?: ListRoomsQuery): Promise<Page<RoomSummary>>;
  createRoom(draft: RoomDraft): Promise<RoomDetail>;
  getRoom(id: string): Promise<RoomDetail>;
  /** `revision` is sent as `If-Match: "<revision>"`; a stale one is a 409 CONFLICT. */
  patchRoom(id: string, patch: Partial<RoomDraft>, revision: number): Promise<RoomDetail>;
  publishRoom(id: string): Promise<PublishRoomResponse>;
  listRoomVersions(id: string): Promise<RoomVersionSummary[]>;
  getLive(id: string): Promise<RoomLive>;
  sendCommand(id: string, req: RoomCommandRequest): Promise<void>;
  setOutflow(id: string, req: OutflowRequest): Promise<PublishRoomResponse>;
  setBroadcast(id: string, req: BroadcastRequest): Promise<PublishRoomResponse>;
  getStats(id: string, range?: { from?: string; to?: string }): Promise<RoomStatsPoint[]>;

  listLayouts(cursor?: string): Promise<Page<LayoutSummary>>;
  listPresets(): Promise<LayoutPresetSummary[]>;
  createLayout(req: CreateLayoutRequest): Promise<LayoutDetail>;
  getLayout(id: string): Promise<LayoutDetail>;
  putLayoutDraft(id: string, doc: LayoutDoc): Promise<LayoutDetail>;
  validateLayout(id: string, doc?: LayoutDoc): Promise<LayoutValidationResult>;
  approveLayout(id: string): Promise<LayoutDetail>;
  publishLayout(id: string): Promise<PublishLayoutResponse>;
  listLayoutVersions(id: string): Promise<LayoutVersionSummary[]>;
  rollbackLayout(id: string, version: number): Promise<PublishLayoutResponse>;

  uploadAsset(file: File, kind: AssetKind): Promise<AssetUploadResponse>;
  listAudit(q?: AuditQuery): Promise<Page<AuditEntry>>;

  listRedisInstances(): Promise<RedisInstanceSummary[]>;

  lookupVisitor(rid: string, qid: string): Promise<VisitorLookup>;
  cancelVisitor(rid: string, qid: string, req: VisitorCancelRequest): Promise<VisitorLookup>;

  listIntegrations(): Promise<IntegrationSummary[]>;
  /** The response carries the read key: it is never returned again. */
  createIntegration(req: CreateIntegrationRequest): Promise<CreateIntegrationResponse>;
  getIntegration(id: string): Promise<IntegrationDetail>;
  /** `revision` is sent as `If-Match: "<revision>"` (428 without, 409 when stale). */
  patchIntegration(
    id: string,
    patch: IntegrationPatch,
    revision: number,
  ): Promise<IntegrationDetail>;
  publishIntegration(id: string): Promise<PublishIntegrationResponse>;
  rotateReadKey(id: string): Promise<RotateReadKeyResponse>;
  listIntegrationVersions(id: string): Promise<IntegrationVersionSummary[]>;

  /** `roomId` set = that room's rules plus the tenant-wide ones. */
  listAccessRules(roomId?: string): Promise<AccessRuleRecord[]>;
  createAccessRule(input: AccessRuleInput): Promise<AccessRuleRecord>;
  /** No `If-Match`: the rules API has no revision (last write wins; see `AccessRules.tsx`). */
  updateAccessRule(id: string, input: AccessRuleInput): Promise<AccessRuleRecord>;
  deleteAccessRule(id: string): Promise<void>;
  getAbuse(roomId: string, range: { from?: string; to?: string }): Promise<AbuseReport>;
}
