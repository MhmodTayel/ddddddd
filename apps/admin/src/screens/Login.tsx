import { Alert, Button, Card, FieldError, Form, Input, Label, TextField } from "@heroui/react";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { FlowGateMark } from "../ui/icons.tsx";

/**
 * Sign-in page. With SSO configured the primary action is the Tazkarti SSO redirect (OIDC code +
 * PKCE, see `auth/`); the development-token form is shown only for local work or when
 * `VITE_ALLOW_DEV_TOKEN=1`.
 */
export function Login({
  onToken,
  onSso,
  showDevToken,
  message,
  ended,
}: {
  onToken: (token: string) => void;
  /** Present when SSO is configured. */
  onSso?: () => void;
  showDevToken: boolean;
  message?: string | null;
  /** The previous session ended (expired or revoked). */
  ended?: boolean;
}) {
  const [token, setToken] = useState("");
  return (
    <div className="grid min-h-screen place-items-center p-6">
      <Card className="w-full max-w-md">
        <Card.Header className="flex flex-col items-start gap-3">
          <FlowGateMark size={40} />
          <Card.Title className="text-xl">{t.login.title}</Card.Title>
          <Card.Description>{onSso ? t.login.intro : t.login.devIntro}</Card.Description>
        </Card.Header>
        <Card.Content className="flex flex-col gap-5">
          {message ? (
            <Alert status="danger" role="alert">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{t.login.ssoFailed}</Alert.Title>
                <Alert.Description>{message}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : ended ? (
            <p className="text-sm text-muted">{t.login.sessionEnded}</p>
          ) : null}
          {onSso ? (
            <Button variant="primary" onPress={onSso}>
              {message ? t.login.ssoRetry : t.login.sso}
            </Button>
          ) : null}
          {onSso && showDevToken ? (
            <p className="text-center text-xs text-muted">{t.login.devSection}</p>
          ) : null}
          {showDevToken ? (
            <Form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (token.trim()) onToken(token.trim());
              }}
            >
              <TextField isRequired value={token} onChange={setToken} name="token" type="password">
                <Label>{t.login.token}</Label>
                <Input placeholder="dev-…" autoComplete="off" dir="ltr" />
                <FieldError />
              </TextField>
              <Button type="submit" variant={onSso ? "outline" : "primary"}>
                {t.login.submit}
              </Button>
            </Form>
          ) : null}
        </Card.Content>
      </Card>
    </div>
  );
}
