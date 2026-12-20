import { type AdminPermission, type AdminUser, can } from "@flowgate/protocol";
import { toast } from "@heroui/react";
import { createContext, useCallback, useContext, useMemo } from "react";
import type { AdminClient } from "../client/index.ts";
import { AdminApiError } from "../client/problem.ts";

export interface AdminCtx {
  client: AdminClient;
  user: AdminUser;
  mock: boolean;
  can: (p: AdminPermission) => boolean;
  dark: boolean;
  setDark: (d: boolean) => void;
  signOut: () => void;
}

export const AdminContext = createContext<AdminCtx | null>(null);

export function useAdmin(): AdminCtx {
  const c = useContext(AdminContext);
  if (!c) throw new Error("AdminContext missing");
  return c;
}

export function makeCan(user: AdminUser) {
  return (p: AdminPermission) => can(user, p);
}

/** Human message for any thrown value (problem title for API errors). */
export function errorMessage(e: unknown): string {
  if (e instanceof AdminApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

export function useNotify() {
  return useMemo(
    () => ({
      ok: (title: string, description?: string) =>
        toast.success(title, description ? { description } : undefined),
      info: (title: string, description?: string) =>
        toast(title, description ? { description } : undefined),
      error: (e: unknown, fallback?: string) =>
        toast.danger(fallback ?? "Something went wrong", { description: errorMessage(e) }),
    }),
    [],
  );
}

export function useCanAll() {
  const { can: c } = useAdmin();
  return useCallback((...ps: AdminPermission[]) => ps.every(c), [c]);
}
