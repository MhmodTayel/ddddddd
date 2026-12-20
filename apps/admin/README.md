# @flowgate/admin

FlowGate operator console (React 19, Tailwind v4, HeroUI v3). English and Arabic (RTL).

## Running

| Mode                   | How                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| Mock data              | `pnpm --filter @flowgate/admin dev`, open `/?mock=1` (also the default when `VITE_ADMIN_API` is unset) |
| Real API, dev token    | set `VITE_ADMIN_API`, paste a token from the API's `ADMIN_DEV_TOKENS`                                  |
| Real API, SSO          | set `VITE_ADMIN_API` and the `VITE_OIDC_*` variables (`.env.example`)                                  |
| End-to-end vs real API | `ADMIN_API_URL=… ADMIN_DEV_TOKEN=… pnpm --filter @flowgate/admin e2e:real`                             |

## Language

Header toggle, persisted in `localStorage` (`flowgate:admin:lang`); `?lang=ar|en` overrides.
`<html lang dir>` follows. Numbers and dates use **Western digits** (`ar-EG-u-nu-latn`)
on purpose: operators compare them with dashboards, logs and API payloads.

## SSO (OIDC Authorization Code + PKCE)

Public client; the browser holds no secret. Implementation: `src/auth/`.

- **Redirect URI:** `https://<console-origin>/auth/callback` (a path, not a hash: RFC 6749 forbids
  fragments in redirect URIs). Register exactly that. The host **must serve `index.html` for
  `/auth/callback`** (SPA fallback); `vite preview`/`dev` already do.
- **Discovery:** `<issuer>/.well-known/openid-configuration`; the document's `issuer` must equal
  `VITE_OIDC_ISSUER`.
- **Storage:** `state`, `nonce` and the PKCE verifier live in `sessionStorage`
  (`flowgate:admin:oidc:pending`), are single use and are removed on the callback. Tokens stay in
  memory only: a reload re-authenticates (silently if the IdP session is alive).
- **Which token is the bearer:** the access token by default; the API checks that its `aud`
  contains `ADMIN_OIDC_AUDIENCE` (default `flowgate-admin`). Set `VITE_OIDC_AUDIENCE` if the IdP
  needs an `audience` parameter to mint such a token. If the IdP only issues id tokens for this
  client, set `VITE_OIDC_TOKEN_USE=id` and make the client id equal `ADMIN_OIDC_AUDIENCE`.
- **Roles** come from the claim named by the API's `ADMIN_OIDC_ROLES_CLAIM` (default `roles`).
- **Refresh:** with a `refresh_token` (IdP must allow it for public clients) the console refreshes
  30 s before expiry, single-flight. Otherwise it re-logs in silently with `prompt=none` in a
  top-level redirect; if that needs interaction the login page is shown. Any API `401` ends the
  session and returns to login.
- The id token's iss/aud/exp/nonce are validated; its signature is not re-verified in the browser
  (it comes straight from the token endpoint over TLS, OIDC Core 3.1.3.7). The API verifies the
  bearer against the JWKS.
- `VITE_ALLOW_DEV_TOKEN=1` keeps the dev-token form visible beside SSO (never in production).

### Trying it against a real IdP (by hand)

1. Register a public client with redirect URI `http://localhost:5174/auth/callback`, grant types
   `authorization_code` (+ `refresh_token` if available), PKCE S256 required.
2. Run the API with `ADMIN_AUTH_MODE=oidc`, `ADMIN_OIDC_ISSUER`, `ADMIN_OIDC_AUDIENCE`,
   `ADMIN_CORS_ORIGINS=http://localhost:5174`; make sure the access token carries the audience and
   a `roles` claim containing e.g. `admin`.
3. `VITE_ADMIN_API=http://localhost:8090 VITE_OIDC_ISSUER=https://sso.example VITE_OIDC_CLIENT_ID=flowgate-admin pnpm --filter @flowgate/admin dev`
4. Open `http://localhost:5174/`, click _Sign in with SSO_, authenticate, expect to land on
   Rooms with your name and role bottom-left. Reload: you should come back signed in without a
   prompt. Delete the IdP session and reload: the login page returns.
5. Failure modes worth checking: wrong audience (API 401, back to login with a message), user with
   no roles (every action disabled), cancelled consent (error alert on the login page).

The whole flow is also tested against an in-process fake IdP in `src/auth/auth.test.ts`.
