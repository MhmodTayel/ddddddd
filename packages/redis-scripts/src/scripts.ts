import { readFileSync } from "node:fs";
import type { Redis } from "ioredis";

export const SCRIPT_NAMES = [
  "enqueue",
  "redeem",
  "lease",
  "tick",
  "consume",
  "cancel",
  "rank",
  "restore",
  "ticket-status",
  "publish-state",
  "try-pass",
  "inflow-flush",
  "safetynet",
  "complete",
  "notify-pop",
  "config-push",
] as const;
export type ScriptName = (typeof SCRIPT_NAMES)[number];

const NUM_KEYS: Record<ScriptName, number> = {
  enqueue: 7,
  redeem: 6,
  lease: 2,
  tick: 6,
  consume: 1,
  cancel: 2,
  rank: 4,
  restore: 3,
  "ticket-status": 5,
  "publish-state": 2,
  "try-pass": 1,
  "inflow-flush": 1,
  safetynet: 5,
  complete: 5,
  "notify-pop": 2,
  "config-push": 1,
};

type Command = (...args: (string | number)[]) => Promise<unknown>;

const registered = new WeakSet<object>();
const cmdName = (n: ScriptName) => `fg_${n.replaceAll("-", "_")}`;

function loadLua(name: ScriptName): string {
  return readFileSync(new URL(`../lua/${name}.lua`, import.meta.url), "utf8");
}

/** Registers all scripts on this client (EVALSHA via defineCommand). Idempotent per client. */
export function registerScripts(redis: Redis): void {
  if (registered.has(redis)) return;
  for (const name of SCRIPT_NAMES) {
    redis.defineCommand(cmdName(name), { numberOfKeys: NUM_KEYS[name], lua: loadLua(name) });
  }
  registered.add(redis);
}

/** Raw script call: returns the flat reply array. */
export async function runScript(
  redis: Redis,
  name: ScriptName,
  args: (string | number)[],
): Promise<string[]> {
  registerScripts(redis);
  const fn = (redis as unknown as Record<string, Command>)[cmdName(name)];
  if (!fn) throw new Error(`script ${name} not registered`);
  const res = (await fn.apply(redis, args)) as unknown[];
  return res.map((v) => String(v));
}

export interface RawReply {
  status: string;
  fields: Record<string, string>;
}

export function parseReply(raw: string[]): RawReply {
  const [status = "INTERNAL", ...rest] = raw;
  const fields: Record<string, string> = {};
  for (let i = 0; i + 1 < rest.length; i += 2) {
    fields[rest[i] as string] = rest[i + 1] as string;
  }
  return { status, fields };
}
