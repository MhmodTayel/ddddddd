import { Alert, Button, Tooltip } from "@heroui/react";
import { useState } from "react";
import { useUi } from "./context.tsx";

export function LangSwitch() {
  const { lang, setLang, t } = useUi();
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={t.switchLangLabel}
      onPress={() => setLang(lang === "en" ? "ar" : "en")}
    >
      {t.switchLang}
    </Button>
  );
}

export function QueueId() {
  const { ctrl, t } = useUi();
  const [copied, setCopied] = useState(false);
  if (!ctrl.queueId) return null;
  const id = ctrl.queueId;
  const copy = () => {
    void navigator.clipboard?.writeText(id).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="flex items-center justify-center gap-2 text-sm text-muted">
      <span>
        {t.pre.qid}:{" "}
        <span className="font-mono text-foreground" dir="ltr">
          {id}
        </span>
      </span>
      <Tooltip>
        <Tooltip.Trigger>
          <Button size="sm" variant="ghost" onPress={copy}>
            {copied ? t.pre.copied : t.pre.copy}
          </Button>
        </Tooltip.Trigger>
        <Tooltip.Content>{t.pre.copy}</Tooltip.Content>
      </Tooltip>
    </div>
  );
}

/** The organiser's live message (state doc), in the visitor's language. */
export function OrganiserNotice() {
  const { ctrl, lang } = useUi();
  const message = ctrl.vm.message;
  if (!message) return null;
  const text = message[lang] || message.en || message.ar;
  if (!text) return null;
  return (
    <Alert status="accent">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description>{text}</Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
