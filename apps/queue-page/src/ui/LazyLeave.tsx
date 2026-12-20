import { Button } from "@heroui/react";
import { lazy, Suspense } from "react";
import { useUi } from "./context.tsx";

const LeaveButton = lazy(() =>
  import("./LeaveButton.tsx").then((m) => ({ default: m.LeaveButton })),
);

/** The confirm dialog (react-aria overlays) is loaded on demand: it is not needed for the first screen. */
export function LazyLeaveButton() {
  const { t } = useUi();
  return (
    <Suspense
      fallback={
        <Button variant="tertiary" size="sm" isDisabled>
          {t.queue.leave}
        </Button>
      }
    >
      <LeaveButton />
    </Suspense>
  );
}
