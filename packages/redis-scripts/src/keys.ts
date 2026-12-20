export interface RoomKeys {
  state: string;
  lease: string;
  seq: string;
  cohort: string;
  thetalog: string;
  bucket: string;
  inflow: string;
  /** RoomConfigSnapshot JSON (control plane writes; data plane reads). */
  config: string;
  /** Latest signed RoomStateDoc (compact JWS), written by the Flow Controller each tick. */
  stateJws: string;
  /** Per-room AES-256 reveal key (base64url). Created by the controller (SET NX) when the room is set up. */
  reveal: string;
  /** Operator commands queue (RPUSH JSON {cmd, by, at}); the controller LPOPs one per tick. */
  cmds: string;
  /** Wave 6: SET of unused invite hashes `ih` (code and token lists); enqueue SREMs one atomically. */
  invites: string;
  /** Wave 6: ZSET qid → redeem time (ms), live sessions for the concurrency cap. */
  active: string;
  /** Wave 6: ZSET of notification opt-ins, score k, member `qid` (user id in the item hash `uid`). */
  notify: string;
  /**
   * Review H11: capped STREAM of queue-item outcomes (`qid status redirects at`), XADDed by redeem.lua /
   * cancel.lua on the room's own instance and drained to PostgreSQL by the flow controller.
   */
  outcomes: string;
}

const prefix = (rid: string) => `flowgate:{${rid}}:`;

export function roomKeys(rid: string): RoomKeys {
  const p = prefix(rid);
  return {
    state: `${p}state`,
    lease: `${p}lease`,
    seq: `${p}seq`,
    cohort: `${p}cohort`,
    thetalog: `${p}thetalog`,
    bucket: `${p}bucket`,
    inflow: `${p}inflow`,
    config: `${p}config`,
    stateJws: `${p}statejws`,
    reveal: `${p}reveal`,
    cmds: `${p}cmds`,
    invites: `${p}invites`,
    active: `${p}active`,
    notify: `${p}notify`,
    outcomes: `${p}outcomes`,
  };
}

export const itemKey = (rid: string, qid: string) => `${prefix(rid)}q:${qid}`;
export const powKey = (rid: string, nonce: string) => `${prefix(rid)}pow:${nonce}`;
export const jtiKey = (rid: string, jti: string) => `${prefix(rid)}jti:${jti}`;
export const roomPattern = (rid: string) => `${prefix(rid)}*`;

/** Pub/sub channel announcing a new RoomConfigSnapshot (message = rid). */
export const CONFIG_CHANNEL = "flowgate:config";
