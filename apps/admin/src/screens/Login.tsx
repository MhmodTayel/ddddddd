import { Button, Card, FieldError, Form, Input, Label, TextField } from "@heroui/react";
import { useState } from "react";
import { t } from "../i18n/index.ts";
import { FlowGateMark } from "../ui/icons.tsx";

/**
 * Development login: paste a dev token (the admin API accepts dev tokens locally).
 * TODO(wave4): replace with the OIDC authorization-code + PKCE redirect; keep `onToken` as the
 * seam (the callback hands the access token to `setToken` in `client/index.ts`).
 */
export function Login({ onToken }: { onToken: (token: string) => void }) {
  const [token, setToken] = useState("");
  return (
    <div className="grid min-h-screen place-items-center p-6">
      <Card className="w-full max-w-md">
        <Card.Header className="flex flex-col items-start gap-3">
          <FlowGateMark size={40} />
          <Card.Title className="text-xl">{t.login.title}</Card.Title>
          <Card.Description>{t.login.intro}</Card.Description>
        </Card.Header>
        <Card.Content>
          <Form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (token.trim()) onToken(token.trim());
            }}
          >
            <TextField isRequired value={token} onChange={setToken} name="token" type="password">
              <Label>{t.login.token}</Label>
              <Input placeholder="dev-…" autoComplete="off" />
              <FieldError />
            </TextField>
            <Button type="submit" variant="primary">
              {t.login.submit}
            </Button>
          </Form>
        </Card.Content>
      </Card>
    </div>
  );
}
