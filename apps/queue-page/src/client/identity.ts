import { IDENTITY_HANDOFF_FRAGMENT } from "@flowgate/protocol";

/**
 * Web login hand-off (wave 7, review #112). The Tazkarti connector appends `#idt=<token>` to the
 * queue URL when it knows the visitor. A fragment never reaches a server, CDN or log; this module
 * reads it once, scrubs it from the address bar, and keeps the token in memory (and in
 * sessionStorage, per room, so a reload still works). The page only forwards the token in the
 * `x-flowgate-identity` header: it neither verifies nor decodes it beyond its expiry time.
 */
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface HandoffEnv {
  /** `location.hash` (with the leading "#"). */
  hash: string;
  /** Replaces the current URL without a navigation (`history.replaceState`). */
  replaceUrl(url: string): void;
  /** The URL with the fragment removed. */
  urlWithoutHash: string;
  nowMs: number;
  storage: StorageLike | undefined;
}

const memory = new Map<string, string>();
const storeKey = (rid: string) => `flowgate:idt:${rid}`;

/** The token in `#idt=…` (and the fragment without it), or null. */
export function parseHandoffFragment(hash: string): { token: string; rest: string } | null {
  const parts = hash.replace(/^#/, "").split("&");
  const found = parts.find((p) => p.startsWith(`${IDENTITY_HANDOFF_FRAGMENT}=`));
  if (found === undefined) return null;
  const token = found.slice(IDENTITY_HANDOFF_FRAGMENT.length + 1);
  if (!/^[A-Za-z0-9._-]{1,1024}$/.test(token)) return null;
  return { token, rest: parts.filter((p) => p !== found && p !== "").join("&") };
}

/** The token's `exp` (epoch seconds), read without verifying; null when unreadable. */
export function handoffExpiry(token: string): number | null {
  try {
    const seg = token.split(".")[2];
    if (!seg) return null;
    const b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
    const exp = (JSON.parse(atob(b64)) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp : null;
  } catch {
    return null;
  }
}

const usable = (token: string, nowMs: number): boolean => {
  const exp = handoffExpiry(token);
  return exp === null || exp * 1000 >= nowMs;
};

/**
 * Call once at start-up for the room being entered: takes the token out of the URL, then makes it
 * available through `getHandoff(rid)`. Without a fragment, a token saved earlier in this tab is
 * restored while it has not expired.
 */
export function captureHandoff(rid: string, env: HandoffEnv): void {
  const parsed = parseHandoffFragment(env.hash);
  if (parsed) {
    env.replaceUrl(env.urlWithoutHash + (parsed.rest ? `#${parsed.rest}` : ""));
    if (usable(parsed.token, env.nowMs)) {
      memory.set(rid, parsed.token);
      try {
        env.storage?.setItem(storeKey(rid), parsed.token);
      } catch {
        // storage unavailable: memory only
      }
      return;
    }
  }
  if (memory.has(rid)) return;
  try {
    const saved = env.storage?.getItem(storeKey(rid));
    if (saved && usable(saved, env.nowMs)) memory.set(rid, saved);
    else if (saved) env.storage?.removeItem(storeKey(rid));
  } catch {
    // ignore
  }
}

/** The hand-off token for this room, if the visitor arrived with one. */
export const getHandoff = (rid: string): string | undefined => memory.get(rid);

/** Test helper. */
export const resetHandoff = (): void => memory.clear();

/** Browser wiring for {@link captureHandoff}. */
export function captureHandoffFromLocation(rid: string): void {
  let storage: Storage | undefined;
  try {
    storage = typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    storage = undefined;
  }
  captureHandoff(rid, {
    hash: location.hash,
    urlWithoutHash: location.pathname + location.search,
    replaceUrl: (url) => history.replaceState(history.state, "", url),
    nowMs: Date.now(),
    storage,
  });
}
