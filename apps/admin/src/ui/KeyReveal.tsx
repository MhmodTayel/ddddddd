import { AlertDialog, Button, Checkbox, Input, Label, TextField } from "@heroui/react";
import { useRef, useState } from "react";
import { t } from "../i18n/index.ts";

/**
 * Shows a secret exactly once. Cannot be dismissed with Esc or a click outside; the close button
 * stays disabled until the person confirms they stored the key.
 */
export function KeyRevealDialog({
  secret,
  title,
  onClose,
}: {
  /** null = closed. */
  secret: string | null;
  title: string;
  onClose: () => void;
}) {
  const [stored, setStored] = useState(false);
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const copy = async () => {
    input.current?.select();
    try {
      await navigator.clipboard.writeText(secret ?? "");
    } catch {
      document.execCommand("copy"); // clipboard API blocked (insecure origin): the text is selected
    }
    setCopied(true);
  };
  const close = () => {
    setStored(false);
    setCopied(false);
    onClose();
  };

  return (
    <AlertDialog>
      <AlertDialog.Backdrop isOpen={secret !== null} isKeyboardDismissDisabled>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="sm:max-w-lg">
            <AlertDialog.Header>
              <AlertDialog.Icon status="warning" />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-4">
              <p
                role="alert"
                className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm font-medium"
              >
                {t.integrations.keyWarning}
              </p>
              <div className="flex items-end gap-2">
                <TextField className="flex-1" fullWidth isReadOnly value={secret ?? ""}>
                  <Label>{t.integrations.readKey}</Label>
                  <Input ref={input} dir="ltr" className="font-mono text-xs" />
                </TextField>
                <Button variant={copied ? "secondary" : "primary"} onPress={() => void copy()}>
                  {copied ? t.integrations.keyCopied : t.integrations.copyKey}
                </Button>
              </div>
              <Checkbox isSelected={stored} onChange={setStored}>
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  {t.integrations.keySaved}
                </Checkbox.Content>
              </Checkbox>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="primary" isDisabled={!stored} onPress={close}>
                {t.common.close}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
