export interface RoomKeys {
  state: string;
  lease: string;
  seq: string;
  cohort: string;
  thetalog: string;
  bucket: string;
  inflow: string;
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
  };
}

export const itemKey = (rid: string, qid: string) => `${prefix(rid)}q:${qid}`;
export const powKey = (rid: string, nonce: string) => `${prefix(rid)}pow:${nonce}`;
export const jtiKey = (rid: string, jti: string) => `${prefix(rid)}jti:${jti}`;
export const roomPattern = (rid: string) => `${prefix(rid)}*`;
