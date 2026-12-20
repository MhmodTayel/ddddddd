// FlowGate k6 load script (doc 60 §6). Run through infra/load/run.sh (grafana/k6 image, host network).
//
// Scenarios (each enabled by a non-zero rate / VU count; all parameters are env):
//   enqueue   ramping arrival rate of challenge → enqueue (PoW solution "0": the room must have
//             pow_diff = 0, see README; a precomputed pool is not needed because k6 has no scrypt/sha
//             solver loop worth running in JS at these rates)
//   state     constant arrival rate of GET /state against the ORIGIN (CDN-like: 1 s cache in prod,
//             so the origin sees far less; this measures the worst case of a cache bypass)
//   journey   VUs that enqueue once, then poll /state with jitter and attempt redeem until 200
//
//   FRONT_URL (http://localhost:18380)  RID (required)
//   ENQUEUE_RATE (iterations/s, default 50)  ENQUEUE_PEAK (default 2x)  DURATION (default 60s)
//   STATE_RATE (default 500)  JOURNEY_VUS (default 50)  PRE_ALLOCATED_VUS / MAX_VUS
import { check, sleep } from "k6";
import http from "k6/http";
import { Counter, Trend } from "k6/metrics";

const FRONT = __ENV.FRONT_URL || "http://localhost:18380";
const RID = __ENV.RID;
if (!RID) throw new Error("RID is required");
const TARGET = __ENV.TARGET || "http://localhost:3000/book/final";
const DURATION = __ENV.DURATION || "60s";
const ENQ = Number(__ENV.ENQUEUE_RATE || 50);
const ENQ_PEAK = Number(__ENV.ENQUEUE_PEAK || ENQ * 2);
const STATE = Number(__ENV.STATE_RATE || 500);
const JOURNEY = Number(__ENV.JOURNEY_VUS || 50);
const PRE = Number(__ENV.PRE_ALLOCATED_VUS || 100);
const MAX = Number(__ENV.MAX_VUS || 1000);

const enqueued = new Counter("fg_enqueued");
const redeemed = new Counter("fg_redeemed");
const redeemNotYet = new Counter("fg_redeem_not_yet");
const joinToRedeem = new Trend("fg_join_to_redeem_ms", true);

const scenarios = {};
if (ENQ > 0)
  scenarios.enqueue = {
    executor: "ramping-arrival-rate",
    exec: "enqueue",
    startRate: Math.max(1, Math.floor(ENQ / 5)),
    timeUnit: "1s",
    preAllocatedVUs: PRE,
    maxVUs: MAX,
    stages: [
      { target: ENQ, duration: "10s" },
      { target: ENQ_PEAK, duration: DURATION },
      { target: Math.max(1, Math.floor(ENQ / 5)), duration: "5s" },
    ],
  };
if (STATE > 0)
  scenarios.state = {
    executor: "constant-arrival-rate",
    exec: "state",
    rate: STATE,
    timeUnit: "1s",
    duration: DURATION,
    preAllocatedVUs: PRE,
    maxVUs: MAX,
  };
if (JOURNEY > 0)
  scenarios.journey = {
    executor: "constant-vus",
    exec: "journey",
    vus: JOURNEY,
    duration: DURATION,
  };

export const options = {
  scenarios,
  thresholds: {
    "http_req_failed{op:enqueue}": ["rate<0.01"],
    "http_req_duration{op:enqueue}": ["p(95)<500"],
    "http_req_duration{op:state}": ["p(95)<250"],
    "http_req_failed{op:state}": ["rate<0.01"],
    "http_req_failed{op:redeem}": ["rate<0.01"],
  },
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
};

const J = { headers: { "content-type": "application/json" } };

function join() {
  const ch = http.post(`${FRONT}/v1/rooms/${RID}/challenge`, "{}", {
    ...J,
    tags: { op: "challenge" },
  });
  if (!check(ch, { "challenge 200": (r) => r.status === 200 })) return null;
  const enq = http.post(
    `${FRONT}/v1/rooms/${RID}/enqueue`,
    JSON.stringify({
      challenge: ch.json("challenge"),
      solution: "0",
      target: TARGET,
      idempotencyKey: `${__VU}-${__ITER}-${Date.now()}-${Math.random()}`,
    }),
    { ...J, tags: { op: "enqueue" } },
  );
  if (!check(enq, { "enqueue 201": (r) => r.status === 201 })) return null;
  enqueued.add(1);
  return enq.json();
}

export function enqueue() {
  join();
}

export function state() {
  const r = http.get(`${FRONT}/v1/rooms/${RID}/state`, { tags: { op: "state" } });
  check(r, { "state 200": (x) => x.status === 200 });
}

export function journey() {
  const t0 = Date.now();
  const t = join();
  if (!t) return sleep(1);
  for (let i = 0; i < 60; i++) {
    sleep(1 + Math.random() * 2); // poll interval with jitter (pollAfterSec 2)
    http.get(`${FRONT}/v1/rooms/${RID}/state`, { tags: { op: "state" } });
    const r = http.post(`${FRONT}/v1/rooms/${RID}/redeem`, JSON.stringify({ ticket: t.ticket }), {
      ...J,
      tags: { op: "redeem" },
      responseCallback: http.expectedStatuses(200, 425),
    });
    if (r.status === 200) {
      redeemed.add(1);
      joinToRedeem.add(Date.now() - t0);
      return;
    }
    redeemNotYet.add(1);
  }
}
