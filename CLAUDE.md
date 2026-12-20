# FlowGate — engineering conventions

FlowGate is Tazkarti's virtual waiting room. The **approved architecture (revision 3)** is in
`docs/queue-it-research/`. Read these before writing code:

- `30-proposed-architecture.md` (§3 components, §4 admission algorithm, §4.8 fail policy)
- `40-data-model-and-api.md` (Redis keys, PostgreSQL tables, token formats, HTTP API)
- `45-ui-ux-design.md` (UI; HeroUI v3)
- `adr/` (accepted decisions)

## Roles

- **Architect** (Opus): owns contracts and reviews every change.
- **Implementers** (Sonnet): build within the contracts.
- **Architect-owned files:** `packages/protocol/src/contract.ts`. Do not change names or shapes there.
  If something in a contract is wrong or missing, say so in your final report instead of working around it.

## Stack

- Node.js 22, TypeScript 5 (strict), ESM only, pnpm workspaces (`packages/*`, `services/*`, `apps/*`).
- Package names: `@flowgate/<dir-name>`.
- **Internal packages export TypeScript source** (`"exports": {".": "./src/index.ts"}`): no build step for libraries.
  Services run with `tsx` in development. Production bundling (esbuild) comes later.
- Every package has a `tsconfig.json` extending `../../tsconfig.base.json` and the scripts `test` (`vitest run`) and `typecheck` (`tsc -p tsconfig.json`).
- Tests: **Vitest**. Lint/format: **Biome** (`pnpm lint`; 2-space indent, double quotes).
- Crypto: Node `node:crypto` on servers. WebCrypto (`globalThis.crypto.subtle`) in browser code.
  Ed25519 JWS compact, `alg: "EdDSA"`, header `{alg, kid, typ}`. No `jose` or other JWT library.
- Redis client: **ioredis** (works with Valkey). Lua scripts are loaded with `defineCommand` (EVALSHA).
- Hot-path HTTP: **plain Fastify** (not NestJS) with pino logging. Admin API: NestJS (later wave).
- Web UI: **React 19 + Tailwind CSS v4 + Vite + HeroUI v3** (`@heroui/react`, `@heroui/styles`), following the HeroUI docs exactly (compound components, e.g. `Card.Header`).
  v3 has no Navbar: use plain HTML. CSS-only animations; respect reduced motion.

## Hard rules

- All sort keys and θ are integers **< 2^53**: cohort `k ∈ [0, 2^52)`, FIFO `k = 2^52 + seq` (review finding #21).
  Never use 2^53 offsets.
- Server time for queue decisions comes from **Redis `TIME`** inside Lua, never from Node clocks.
- One Redis round trip per data-plane request: one atomic Lua call on the room's instance.
- Active rooms **fail closed**. Only dormant safety-net `try-pass` may fail open.
- No secrets in the repo. Config comes from environment variables, with `.env.example` documenting them.
- Every module has tests. Integration tests use the local stack (`pnpm infra:up`):
  - Valkey: `redis://localhost:6379`
  - PostgreSQL: `postgres://flowgate:flowgate@localhost:5432/flowgate`
  - RabbitMQ: `amqp://localhost:5672`

  Use unique room IDs per test so tests can run in parallel.
- Keep functions small and typed; no `any` without a comment explaining why.
- Before finishing, run `pnpm --filter <pkg> typecheck`, `pnpm --filter <pkg> test` and `pnpm lint` (with `--write` for formatting) for the packages you touched, and report the results.
