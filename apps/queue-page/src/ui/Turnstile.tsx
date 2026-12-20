import { Button } from "@heroui/react";
import { useUi } from "./context.tsx";

/**
 * Cloudflare Turnstile slot (D14). TODO(wave3): load the Turnstile script (challenges.cloudflare.com),
 * render the widget with the site key and call `onToken` with the response. Until then only the mock
 * room (which asks for a captcha in `scenario=captcha`) shows a stand-in button.
 */
export function Turnstile({ onToken }: { onToken(token: string): void }) {
  const { t, mock } = useUi();
  if (!mock) return <p className="text-sm text-muted">Turnstile: TODO(wave3)</p>;
  return (
    <Button variant="secondary" onPress={() => onToken("mock-captcha-token")}>
      {t.challenge.verify}
    </Button>
  );
}
