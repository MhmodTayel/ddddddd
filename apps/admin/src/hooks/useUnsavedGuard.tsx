import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import { type GuardState, onHashChange } from "../lib/unsavedGuard.ts";
import { ConfirmDialog } from "../ui/controls.tsx";

/**
 * Warns before the user loses unsaved edits: the browser's own prompt on reload / tab close, and a
 * dialog for in-app navigation (hash changes are undone, then replayed if the user confirms).
 * Render the returned `dialog` once in the screen.
 */
export function useUnsavedGuard(dirty: boolean): { dialog: React.ReactNode } {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const state = useRef<GuardState>({ current: location.hash, pending: null });
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    const onHash = () => {
      const r = onHashChange(state.current, location.hash, dirtyRef.current);
      state.current = r.state;
      if (r.revertTo !== null) {
        // No new history entry, no extra hashchange: put the URL back synchronously.
        history.replaceState(history.state, "", r.revertTo);
        setPending(r.state.pending);
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  const leave = useCallback(() => {
    const target = pending;
    setPending(null);
    dirtyRef.current = false;
    if (target) location.hash = target;
  }, [pending]);

  const L = t.layoutEditor;
  const dialog = (
    <ConfirmDialog
      isOpen={pending !== null}
      onOpenChange={(o) => {
        if (!o) setPending(null);
      }}
      title={L.leaveTitle}
      confirmLabel={L.leaveConfirm}
      status="warning"
      cancelLabel={L.leaveStay}
      onConfirm={leave}
    >
      <p className="text-sm text-muted">{L.leaveBody}</p>
    </ConfirmDialog>
  );
  return { dialog };
}
