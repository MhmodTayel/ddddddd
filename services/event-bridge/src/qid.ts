import { deterministicQid, hashIdentity } from "@flowgate/protocol/node";

export interface QidSecrets {
  roomSecret: Uint8Array;
  hashPepper: Uint8Array;
}

/**
 * The qid of the visitor's queue item in room `rid`: the one the event carries, else derived exactly as
 * the Front API does at enqueue (`idh = hashIdentity(pepper, userId)`, `deterministicQid(roomSecret, rid, idh)`).
 */
export function resolveQid(
  s: QidSecrets,
  rid: string,
  d: { flowgateQid?: string; userId?: string },
): string | null {
  if (d.flowgateQid) return d.flowgateQid;
  if (!d.userId) return null;
  return deterministicQid(s.roomSecret, rid, hashIdentity(s.hashPepper, d.userId));
}
