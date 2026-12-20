import { AlertDialog, Button, Checkbox } from "@heroui/react";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { downloadText } from "../lib/csv.ts";

/** Lines rendered in the dialog: a 50,000-line list would freeze the page. Copy/CSV carry them all. */
export const PREVIEW_LINES = 200;

/** Writes to the clipboard, falling back to a hidden textarea where the API is blocked. */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

export interface OneTime {
  title: string;
  items: string[];
  /** Download name, e.g. `partner-codes.csv`. */
  filename: string;
  toCsv: (items: readonly string[]) => string;
}

/**
 * Shows secrets (generated invite codes, issued invite links) exactly once. Like `KeyRevealDialog`
 * it cannot be dismissed with Esc or a click outside; Close stays disabled until the person
 * confirms they saved the list. Copy and CSV download carry the full list.
 */
export function OneTimeListDialog({
  data,
  onClose,
}: {
  data: OneTime | null;
  onClose: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const items = data?.items ?? [];
  const shown = items.slice(0, PREVIEW_LINES);

  const close = () => {
    setSaved(false);
    setCopied(false);
    onClose();
  };

  return (
    <AlertDialog>
      <AlertDialog.Backdrop isOpen={data !== null} isKeyboardDismissDisabled>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="sm:max-w-2xl">
            <AlertDialog.Header>
              <AlertDialog.Icon status="warning" />
              <AlertDialog.Heading>{data?.title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-4">
              <p
                role="alert"
                className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm font-medium"
              >
                {t.invites.revealWarning}
              </p>
              <textarea
                readOnly
                dir="ltr"
                rows={8}
                aria-label={t.invites.revealAria}
                value={shown.join("\n")}
                className="w-full resize-y rounded-xl border border-border bg-field p-3 font-mono text-xs"
              />
              {items.length > shown.length ? (
                <p className="text-xs text-muted">
                  {t.invites.revealPreview(shown.length, items.length)}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant={copied ? "secondary" : "primary"}
                  onPress={() => {
                    void copyText(items.join("\n")).then(() => setCopied(true));
                  }}
                >
                  {copied ? t.invites.copiedAll : t.invites.copyAll}
                </Button>
                <Button
                  variant="outline"
                  onPress={() => data && downloadText(data.filename, data.toCsv(data.items))}
                >
                  {t.invites.downloadCsv}
                </Button>
              </div>
              <Checkbox isSelected={saved} onChange={setSaved}>
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  {t.invites.revealAck}
                </Checkbox.Content>
              </Checkbox>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="primary" isDisabled={!saved} onPress={close}>
                {t.common.close}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
