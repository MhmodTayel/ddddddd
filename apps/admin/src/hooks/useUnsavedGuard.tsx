import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import { setNavGuard } from "../lib/router.ts";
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
    // Vetoes the router's navigation while dirty: the URL goes back, the dialog asks.
    const guard = (next: string): boolean => {
      const r = onHashChange(state.current, next, dirtyRef.current);
      state.current = r.state;
      if (r.revertTo === null) return true;
      history.replaceState(history.state, "", r.revertTo);
      setPending(r.state.pending);
      return false;
    };
    const release = setNavGuard(guard);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      release();
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  const leave = useCallback(() => {
    const target = pending;
    setPending(null);
    dirtyRef.current = false;
    if (target) {
      state.current = { current: target, pending: null };
      location.hash = target;
    }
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
