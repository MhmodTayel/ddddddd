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
  };
}

export const itemKey = (rid: string, qid: string) => `${prefix(rid)}q:${qid}`;
export const powKey = (rid: string, nonce: string) => `${prefix(rid)}pow:${nonce}`;
export const jtiKey = (rid: string, jti: string) => `${prefix(rid)}jti:${jti}`;
export const roomPattern = (rid: string) => `${prefix(rid)}*`;

/** Pub/sub channel announcing a new RoomConfigSnapshot (message = rid). */
export const CONFIG_CHANNEL = "flowgate:config";
