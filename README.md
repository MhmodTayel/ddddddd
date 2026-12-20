# FlowGate

Tazkarti's virtual waiting room. Architecture and decisions: `docs/queue-it-research/`; engineering
conventions: `CLAUDE.md`; operations: `docs/queue-it-research/runbooks/`.

## Local development

```sh
pnpm install
pnpm infra:up        # Valkey :6379, PostgreSQL :5432, RabbitMQ :5672
pnpm --filter @flowgate/db migrate
pnpm test            # integration tests use the local stack and unique room ids
```

### Keeping the shared dev database clean (`pnpm dev:clean`)

Test suites and e2e scripts insert `published` rooms into the shared local database, and every local flow
controller leads every published room. Suites archive their own rooms on cleanup, but a crashed run leaves
rooms behind (and old rooms created under another KEK make controllers log `room_secret ... not in the KEK
keyring` forever). Run:

```sh
pnpm dev:clean                       # archive published test rooms, delete their Valkey keys
pnpm dev:clean --dry-run             # list what would be archived
pnpm dev:clean --min-age-min 0       # also rooms touched in the last 10 minutes (default 10)
```

It only touches rooms whose id starts with a known test prefix (`e2e-`, `fc-`, `room-`, `w<N>-`, ...; see
`packages/db/src/devClean.ts`), skips rooms updated in the last `--min-age-min` minutes so a running test is
not cut off, and **refuses to run unless `DATABASE_URL` and `REDIS_URL` point at localhost**.
