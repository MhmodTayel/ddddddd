# Local load run (laptop-class container; NOT a design-point result)

**Setup.** One Linux VM, 4 vCPU Intel Xeon, 16 GB RAM, everything on the same machine: k6 (Docker, host network),
one Front API process and one Flow Controller process under `tsx` (development mode, not the esbuild bundle), a single
Valkey 8 (`pnpm infra:up`, no replica, no `WAIT`), PostgreSQL, RabbitMQ, SeaweedFS. Room: `pow_diff 0`, T0 in the past
(FIFO phase), 120 000/min outflow, tick 500 ms. Command:

```sh
RID=<rid> DURATION=60s ENQUEUE_RATE=100 ENQUEUE_PEAK=300 STATE_RATE=1000 JOURNEY_VUS=50 \
  PRE_ALLOCATED_VUS=200 MAX_VUS=1000 infra/load/run.sh
```

**Results** (75 s, thresholds all passed, 0 failed requests of 92 882):

| Metric                                       | Value                                                                                                    |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Enqueue (challenge + enqueue), ramp 20→300/s | 14 920 enqueued (avg 199/s over 75 s, 300/s at peak), 100 % 201                                          |
| `enqueue` request latency                    | avg 3.7 ms · p95 8.0 ms · p99 12.8 ms · max 47 ms                                                        |
| `GET /state` at 1000/s against the origin    | 61 521 requests (incl. journey polls), 100 % 200; avg 2.4 ms · p95 7.5 ms · p99 14.1 ms · max 137 ms     |
| `redeem` (journey VUs)                       | 1 521 redeemed, 0 failures; join→redeem avg 2.0 s (bounded by the 1–3 s poll interval, not by admission) |
| All requests                                 | 1 238 req/s, p95 7.2 ms, p99 13.3 ms                                                                     |

**Caveats (read before quoting any number).**

- A single VM with k6 and all services on the same 4 vCPU: the generator competes with the system under test, and
  loopback has no network latency, TLS, ingress, Cloudflare or pod-network overhead. These numbers are a smoke test of the scripts and of the
  absence of functional errors under concurrency, **not capacity figures**.
- Services run through `tsx` in one process each; production runs the bundled images in many pods behind an HPA.
- Valkey was a single instance with no replica, so no `min-replicas-to-write` or `WAIT 1` cost is included (that
  costs a replica round trip per write in production, doc 60 §1).
- `pow_diff 0`: no client-side PoW cost and no PoW-induced arrival smoothing.
- The 1000/s `/state` load hits the origin; in production the CDN absorbs it with a 1 s cache.
- The design-point run (doc 60 §6: 1M+ visitors, the enqueue burst at T0, Sentinel topology, DC network) is a **go-live gate on real hardware**
  (spike 1/5) and has not been done.
