import type { RoomInfo } from "@flowgate/protocol";
import { Button } from "@heroui/react";
import { useEffect, useRef, useState } from "react";
import { useUi } from "./context.tsx";

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
  render(
    el: HTMLElement,
    opts: {
      sitekey: string;
      callback(token: string): void;
      "error-callback"?(): void;
      "expired-callback"?(): void;
      theme?: "light" | "dark" | "auto";
    },
  ): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<TurnstileApi> | null = null;

/** Loads Cloudflare's script on first use only (never for rooms without a captcha). */
function loadTurnstile(): Promise<TurnstileApi> {
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    const el = document.createElement("script");
    el.src = SCRIPT_SRC;
    el.async = true;
    el.onload = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile missing"));
    el.onerror = () => {
      scriptPromise = null;
      reject(new Error("turnstile failed to load"));
    };
    document.head.appendChild(el);
  });
  return scriptPromise;
}

/**
 * Cloudflare Turnstile (D14). Rendered only when `RoomInfo.captcha` is set. The mock room shows a
 * stand-in button instead and never touches the network.
 */
export function Turnstile({
  captcha,
  onToken,
}: {
  captcha: RoomInfo["captcha"];
  onToken(token: string): void;
}) {
  const { t, mock } = useUi();
  if (!captcha) return <p className="text-sm text-muted">{t.challenge.captchaUnavailable}</p>;
  if (mock) {
    return (
      <Button variant="secondary" onPress={() => onToken("mock-captcha-token")}>
        {t.challenge.verify}
      </Button>
    );
  }
  return <RealTurnstile siteKey={captcha.siteKey} onToken={onToken} />;
}

function RealTurnstile({ siteKey, onToken }: { siteKey: string; onToken(token: string): void }) {
  const { t } = useUi();
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const cb = useRef(onToken);
  cb.current = onToken;
  useEffect(() => {
    let widget: string | null = null;
    let api: TurnstileApi | null = null;
    let live = true;
    loadTurnstile()
      .then((ts) => {
        if (!live || !host.current) return;
        api = ts;
        widget = ts.render(host.current, {
          sitekey: siteKey,
          theme: "auto",
          callback: (token) => cb.current(token),
          "error-callback": () => setFailed(true),
        });
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      if (api && widget !== null) api.remove(widget);
    };
  }, [siteKey]);
  if (failed) return <p className="text-sm text-danger">{t.challenge.captchaUnavailable}</p>;
  return <div ref={host} />;
}
