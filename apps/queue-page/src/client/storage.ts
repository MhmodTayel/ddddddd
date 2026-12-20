import type { TicketClaims } from "@flowgate/protocol";
import type { LocalFlags } from "../domain/viewModel.ts";
import type { QueueTicket } from "./types.ts";

/** What survives a reload ("never punish refresh"). */
export interface PersistedQueue {
  ticket: QueueTicket;
  initialAhead: number | null;
  eligibleAtMs: number | null;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const key = (rid: string) => `flowgate:ticket:${rid}`;

function isClaims(v: unknown): v is TicketClaims {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.rid === "string" &&
    typeof c.qid === "string" &&
    typeof c.exp === "number" &&
    (c.ph === "pre" || c.ph === "q")
  );
}

export function loadPersisted(
  rid: string,
  nowMs: number,
  storage: StorageLike | undefined = safeStorage(),
): PersistedQueue | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key(rid));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<PersistedQueue>;
    if (!v.ticket || typeof v.ticket.jws !== "string" || !isClaims(v.ticket.claims)) return null;
    if (v.ticket.claims.rid !== rid) return null;
    // Keep expired tickets for one hour so the UI can say "expired" instead of silently re-queuing.
    if (v.ticket.claims.exp * 1000 + 3_600_000 < nowMs) {
      storage.removeItem(key(rid));
      return null;
    }
    return {
      ticket: v.ticket,
      initialAhead: typeof v.initialAhead === "number" ? v.initialAhead : null,
      eligibleAtMs: typeof v.eligibleAtMs === "number" ? v.eligibleAtMs : null,
    };
  } catch {
    return null;
  }
}

export function savePersisted(
  rid: string,
  value: PersistedQueue,
  storage: StorageLike | undefined = safeStorage(),
): void {
  try {
    storage?.setItem(key(rid), JSON.stringify(value));
  } catch {
    // Private mode / quota: the queue still works, only refresh-restore is lost.
  }
}

export function clearPersisted(rid: string, storage: StorageLike | undefined = safeStorage()) {
  try {
    storage?.removeItem(key(rid));
  } catch {
    // ignore
  }
}

export function persistedFlags(
  f: LocalFlags,
): Pick<PersistedQueue, "initialAhead" | "eligibleAtMs"> {
  return { initialAhead: f.initialAhead, eligibleAtMs: f.eligibleAtMs };
}

export function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
