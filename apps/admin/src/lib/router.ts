import { useSyncExternalStore } from "react";

/** Hash router: `#/rooms/egypt-morocco/live`. The query string (`?mock=1`) lives outside the hash. */
export function currentPath(hash = location.hash): string[] {
  const p = hash.replace(/^#\/?/, "").split("?")[0] ?? "";
  return p.split("/").filter(Boolean).map(decodeURIComponent);
}

export function toHash(...parts: string[]): string {
  return `#/${parts.map(encodeURIComponent).join("/")}`;
}

export function navigate(...parts: string[]): void {
  location.hash = toHash(...parts);
}

/**
 * Navigation guard (unsaved edits). Called with the new hash before the router re-renders; it
 * returns false to veto (it is then responsible for putting the URL back). The router's own
 * listener runs first, so the guard cannot live in a separate `hashchange` listener.
 */
export type NavGuard = (nextHash: string) => boolean;
let navGuard: NavGuard | null = null;
export function setNavGuard(g: NavGuard | null): () => void {
  navGuard = g;
  return () => {
    if (navGuard === g) navGuard = null;
  };
}

const subscribe = (cb: () => void) => {
  const onChange = () => {
    if (navGuard && !navGuard(location.hash)) return;
    cb();
  };
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
};

export function usePath(): string[] {
  const raw = useSyncExternalStore(subscribe, () => location.hash);
  return currentPath(raw);
}

export type Route =
  | { name: "rooms" }
  | { name: "room-new" }
  | { name: "room"; id: string; view: "edit" | "live" }
  | { name: "layouts" }
  | { name: "layout"; id: string }
  | { name: "integrations" }
  | { name: "integration"; id: string }
  | { name: "access-rules" }
  | { name: "audit" }
  | { name: "not-found" };

export function matchRoute(p: string[]): Route {
  const [a, b, c] = p;
  if (!a) return { name: "rooms" };
  if (a === "rooms") {
    if (!b) return { name: "rooms" };
    if (b === "new") return { name: "room-new" };
    return { name: "room", id: b, view: c === "live" ? "live" : "edit" };
  }
  if (a === "layouts") return b ? { name: "layout", id: b } : { name: "layouts" };
  if (a === "integrations") return b ? { name: "integration", id: b } : { name: "integrations" };
  if (a === "access-rules") return { name: "access-rules" };
  if (a === "audit") return { name: "audit" };
  return { name: "not-found" };
}
