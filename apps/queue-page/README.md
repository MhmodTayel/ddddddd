# @flowgate/queue-page

The visitor-facing FlowGate waiting-room page (React 19, Tailwind v4, HeroUI v3, Vite).

- Real URLs: `/r/{rid}?target=<url>[&l=<layoutId>][&lang=ar|en]` (`queueUrl` in the contract).
  `rid` comes from the path, `lang` is the initial locale. `l` is ignored for now
  (`TODO(wave3)`): the server decides which layouts a room may use.
- Mock mode (no backend): `?mock=1` plus `lang`, `t`, `speed`, `scenario=paused|ended|expired|offline|captcha`,
  `layout=blocks|html`, `preset=<id>` (a ready-made theme from `@flowgate/layout-presets`),
  `existing=1` (returning visitor), `skew=<s>` (server clock offset), `hideahead=1`
  (`showUsersAhead: false`), `statusfail=1`, `pow=<s>`.
- `pnpm build && pnpm size` (first-screen JS budget 150 KB gzip), `pnpm screenshots`.

## Content-Security-Policy

Base policy for the page (assets origin = the CDN that serves layouts and uploaded images):

```
default-src 'self';
script-src 'self';
worker-src 'self' blob:;
style-src 'self' 'unsafe-inline';
img-src 'self' data: https://<assets-origin>;
connect-src 'self' https://<front-api-origin> https://<assets-origin>;
font-src 'self';
```

The PoW runs in a Web Worker bundled by Vite (`worker-src 'self'`; `blob:` only if the worker is inlined).

**Turnstile** is loaded only for rooms whose `RoomInfo.captcha` is set. Rooms with a captcha add:

```
script-src  https://challenges.cloudflare.com;
frame-src   https://challenges.cloudflare.com;
connect-src https://challenges.cloudflare.com;
```

Rooms without a captcha keep the base policy: the page never requests `challenges.cloudflare.com`.
