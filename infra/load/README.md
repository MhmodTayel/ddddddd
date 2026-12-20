# FlowGate load tests (k6)

`flowgate.js` implements the scenarios of doc 60 §6; `run.sh` runs it with the `grafana/k6` image on the host network.

| Scenario  | What it does                                                                                                                   | Env                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| `enqueue` | ramping arrival rate of `challenge` → `enqueue` (burst: ramps to `ENQUEUE_PEAK`)                                               | `ENQUEUE_RATE`, `ENQUEUE_PEAK` |
| `state`   | constant arrival rate of `GET /state` **against the origin** (a cache-bypass worst case; the CDN absorbs ≥ 99 % in production) | `STATE_RATE`                   |
| `journey` | VUs that enqueue once, poll `/state` with jitter and try `/redeem` until 200 (425 = not yet eligible)                          | `JOURNEY_VUS`                  |

Common env: `FRONT_URL` (default `http://localhost:18380`), `RID` (required), `TARGET`, `DURATION`, `PRE_ALLOCATED_VUS`, `MAX_VUS`.
Set a rate to `0` to disable a scenario. Thresholds (p95 enqueue < 500 ms, p95 state < 250 ms, < 1 % failures) fail the run.

**PoW.** k6 cannot cheaply grind a hash puzzle at thousands of iterations per second, so the load room is created with
`pow_diff = 0` (allowed by the schema: `BETWEEN 0 AND 24`); the solution `"0"` then verifies. The challenge round trip and
the server-side verification still happen, only the client's CPU cost is removed. For a design-point run against a
production-like room, precompute a pool of `(challenge, solution)` pairs per source IP (challenges are bound to the IP
prefix and expire) or run k6 from several hosts with a small helper; this is not done here.

## Local run

```sh
pnpm infra:up
pnpm --filter @flowgate/e2e load:stack            # Front API + Controller + a pow_diff 0 room; prints FRONT_URL=… RID=…
RID=<printed rid> DURATION=60s ENQUEUE_RATE=100 ENQUEUE_PEAK=300 STATE_RATE=1000 JOURNEY_VUS=50 infra/load/run.sh
```

Against a Sentinel topology: `pnpm infra:ha:up`, then
`LOAD_EXTRA_ENV='{"FLOWGATE_REDIS_INSTANCES":"{\"default\":{…}}"}' pnpm --filter @flowgate/e2e load:stack`
(see `infra/docker-compose.ha.yml` for the JSON). Results of the last local run: `RESULTS-local.md`.
