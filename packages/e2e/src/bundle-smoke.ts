/**
 * Production bundle smoke: starts the esbuild bundles (each service dist/main.mjs, run `pnpm -r build` first) with
 * real env against the local stack and checks Front API /readyz, Flow Controller /healthz and Event Bridge /readyz (RabbitMQ consumer subscribed).
 * Run from the repository root: pnpm --filter @flowgate/e2e bundle-smoke
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { b64uEncode } from "@flowgate/protocol";
import { newKeyringEntry } from "@flowgate/protocol/node";

const secret = () => b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
const ring = (p: string) => JSON.stringify([newKeyringEntry(`${p}-1`)]);
const env = {
  ...process.env,
  NODE_ENV: "development",
  LOG_LEVEL: "warn",
  REDIS_URL: "redis://localhost:6379",
  DATABASE_URL: "postgres://flowgate:flowgate@localhost:5432/flowgate",
  FLOWGATE_KEYS_TICKET: ring("tk"),
  FLOWGATE_KEYS_ADMISSION: ring("adm"),
  FLOWGATE_KEYS_STATE: ring("st"),
  FLOWGATE_KEYS_CHALLENGE: ring("ch"),
  FLOWGATE_KEYS_SNAPSHOT: ring("snap"),
  FLOWGATE_ROOM_SECRET: secret(),
  FLOWGATE_HASH_PEPPER: secret(),
  // Same stable KEK as stack.ts, so rooms other local runs left in the dev database still decrypt.
  FLOWGATE_KEK: b64uEncode(createHash("sha256").update("flowgate-e2e-kek").digest()),
  FLOWGATE_KEK_ID: "kek-e2e",
  FRONT_PORT: "28081",
  FRONT_METRICS_PORT: "28091",
  CONTROLLER_ID: "bundle-smoke",
  CONTROLLER_PORT: "29101",
  AMQP_URL: "amqp://localhost:5672",
  EVENT_BRIDGE_PORT: "29102",
};
const ROOT = new URL("../../../", import.meta.url).pathname;
const run = (f: string) => spawn("node", [`${ROOT}${f}`], { env, stdio: "inherit" });
const kids = [
  run("services/front-api/dist/main.mjs"),
  run("services/flow-controller/dist/main.mjs"),
  run("services/event-bridge/dist/main.mjs"),
];
await new Promise((r) => setTimeout(r, 4000));
let failed = false;
for (const u of [
  "http://localhost:28081/readyz",
  "http://localhost:28091/metrics",
  "http://localhost:29101/healthz",
  "http://localhost:29101/metrics",
  "http://localhost:29102/readyz",
  "http://localhost:29102/metrics",
]) {
  const r = await fetch(u).catch(() => null);
  console.log(u, r?.status ?? "unreachable");
  if (r?.status !== 200) failed = true;
}
for (const k of kids) k.kill("SIGTERM");
process.exit(failed ? 1 : 0);
