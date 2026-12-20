import { AlertDialog, Button } from "@heroui/react";
import { useUi } from "./context.tsx";

/** Leaving always goes through a confirmation `AlertDialog` (a mis-tap would lose the place). */
export function LeaveButton() {
  const { t, ctrl, copy } = useUi();
  return (
    <AlertDialog>
      <Button variant="tertiary" size="sm">
        {t.queue.leave}
      </Button>
      <AlertDialog.Backdrop isDismissable>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="sm:max-w-sm">
            <AlertDialog.Header>
              <AlertDialog.Icon status="danger" />
              <AlertDialog.Heading>{t.leave.title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>
              <p>{t.leave.body}</p>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button slot="close" variant="tertiary">
                {t.leave.cancel}
              </Button>
              <Button slot="close" variant="danger" onPress={ctrl.actions.leave}>
                {copy("leave.confirm")}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
