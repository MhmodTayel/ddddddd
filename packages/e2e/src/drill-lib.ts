/**
 * Shared machinery for the game-day drills (`drill-failover.ts`, `drill-controller-kill.ts`):
 * a traffic driver (enqueue / state / redeem), a request timeline, and the invariant report.
 * Everything a drill asserts is observed from the outside, through the Front API's public HTTP
 * surface and PostgreSQL, like a real visitor and an operator would.
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import {
  type EnqueueResponse,
  type RoomStateDoc,
  solvePow,
  type TicketStatusResponse,
} from "@flowgate/protocol";
import { verifyState } from "@flowgate/protocol/node";
import { sleep } from "./stack.ts";

export const TARGET = "http://localhost:3000/book/final";

export type Op = "enqueue" | "state" | "redeem" | "readyz";
/** status 0 = network error or client timeout. */
export interface Sample {
  t: number;
  op: Op;
  status: number;
}
export interface Held {
  qid: string;
  ticket: string;
}
export interface StateSample {
  t: number;
  theta: number;
  v: number;
  issuedAt: number;
  phase: string;
}

const REQUEST_TIMEOUT_MS = 4000;

async function http(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  return { status: res.status, text };
}
const tryHttp = (...a: Parameters<typeof http>) =>
  http(...a).catch(() => ({ status: 0, text: "" }));

export class Traffic {
  readonly samples: Sample[] = [];
  readonly states: StateSample[] = [];
  readonly redeemedQids: string[] = [];
  /** Tickets joined by the traffic loop and not redeemed yet. */
  readonly pending: Held[] = [];
  readonly held: Held[] = [];
  private stopped = false;
  private loops: Promise<void>[] = [];
  private keys = new Map<string, KeyObject>();

  constructor(
    private readonly front: string,
    readonly rid: string,
  ) {}

  private rec(op: Op, status: number) {
    this.samples.push({ t: Date.now(), op, status });
  }

  async loadKeys(): Promise<void> {
    const jwks = (await (await fetch(`${this.front}/.well-known/flowgate-jwks.json`)).json()) as {
      keys: { kid: string }[];
    };
    this.keys = new Map(
      jwks.keys.map((k) => [k.kid, createPublicKey({ key: k as never, format: "jwk" })]),
    );
  }

  async join(record = true): Promise<(EnqueueResponse & { status: number }) | { status: number }> {
    const rid = this.rid;
    const ch = await tryHttp("POST", `${this.front}/v1/rooms/${rid}/challenge`, {});
    if (ch.status !== 200) {
      if (record) this.rec("enqueue", ch.status);
      return { status: ch.status };
    }
    const challenge = (JSON.parse(ch.text) as { challenge: string }).challenge;
    const c = JSON.parse(Buffer.from(challenge.split(".")[1] ?? "", "base64url").toString());
    const r = await tryHttp("POST", `${this.front}/v1/rooms/${rid}/enqueue`, {
      challenge,
      solution: solvePow(c.nonce, c.diff),
      target: TARGET,
      idempotencyKey: crypto.randomUUID(),
    });
    if (record) this.rec("enqueue", r.status);
    if (r.status === 200 || r.status === 201)
      return { ...(JSON.parse(r.text) as EnqueueResponse), status: r.status };
    return { status: r.status };
  }

  async pollState(): Promise<StateSample | null> {
    const r = await tryHttp("GET", `${this.front}/v1/rooms/${this.rid}/state`);
    this.rec("state", r.status);
    if (r.status !== 200) return null;
    try {
      const s: RoomStateDoc = verifyState(r.text, { keys: this.keys });
      const sample = {
        t: Date.now(),
        theta: s.theta,
        v: s.v,
        issuedAt: s.issuedAt,
        phase: s.phase,
      };
      this.states.push(sample);
      return sample;
    } catch {
      return null;
    }
  }

  async ticketEligible(h: Held): Promise<boolean> {
    const r = await tryHttp(
      "GET",
      `${this.front}/v1/rooms/${this.rid}/tickets/${h.qid}`,
      undefined,
      {
        "x-flowgate-ticket": h.ticket,
      },
    );
    return r.status === 200 && (JSON.parse(r.text) as TicketStatusResponse).eligible;
  }

  async redeem(h: Held, record = true): Promise<number> {
    const r = await tryHttp("POST", `${this.front}/v1/rooms/${this.rid}/redeem`, {
      ticket: h.ticket,
    });
    if (record) this.rec("redeem", r.status);
    return r.status;
  }

  /** Starts the background workers: joiner (rate/s), state poller, redeemer, readyz probe. */
  start(joinPerSec: number): void {
    const loop = (fn: () => Promise<void>, everyMs: number) =>
      this.loops.push(
        (async () => {
          while (!this.stopped) {
            await fn().catch(() => {});
            await sleep(everyMs);
          }
        })(),
      );
    loop(async () => {
      const r = await this.join();
      if ("ticket" in r) this.pending.push({ qid: r.qid, ticket: r.ticket });
    }, 1000 / joinPerSec);
    loop(async () => void (await this.pollState()), 200);
    loop(async () => {
      // Redeem the oldest pending tickets; 425 = not eligible yet (kept), 200 = admitted.
      for (const h of this.pending.slice(0, 3)) {
        const st = await this.redeem(h);
        if (st === 200) {
          this.redeemedQids.push(h.qid);
          this.pending.splice(this.pending.indexOf(h), 1);
        }
      }
    }, 300);
    loop(async () => {
      const r = await tryHttp("GET", `${this.front}/readyz`);
      this.rec("readyz", r.status);
    }, 250);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all(this.loops);
  }
}

// ---------- invariant report ----------

export interface Verdict {
  name: string;
  pass: boolean;
  detail: string;
}

export function printReport(title: string, vs: Verdict[]): boolean {
  const w = Math.max(...vs.map((v) => v.name.length));
  console.log(`\n${title}\n${"=".repeat(title.length)}`);
  for (const v of vs) console.log(`${v.pass ? "PASS" : "FAIL"}  ${v.name.padEnd(w)}  ${v.detail}`);
  const failed = vs.filter((v) => !v.pass).length;
  console.log(`\n${failed === 0 ? "ALL INVARIANTS HELD" : `${failed} INVARIANT(S) VIOLATED`}`);
  return failed === 0;
}

/** θ and the state version never decrease across all verified state documents. */
export function thetaMonotone(states: StateSample[]): Verdict {
  let bad = "";
  let maxTheta = -1;
  let maxV = -1;
  for (const s of states) {
    if (s.theta < maxTheta) bad ||= `θ went ${maxTheta} → ${s.theta}`;
    if (s.v < maxV) bad ||= `v went ${maxV} → ${s.v}`;
    maxTheta = Math.max(maxTheta, s.theta);
    maxV = Math.max(maxV, s.v);
  }
  return {
    name: "θ (and state v) never decrease",
    pass: bad === "" && states.length > 0,
    detail: bad || `${states.length} verified state documents, final θ=${maxTheta}`,
  };
}

const CLEAN_CLOSED = new Set([503, 0]);

/**
 * Fail-closed accounting for write/redeem traffic: every failure must be a 503 (or a timeout) and
 * lie inside the fault window [faultAt, recoveredAt + graceMs]; nothing before the fault or after
 * recovery.
 */
export function failClosedOnlyInGap(
  samples: Sample[],
  faultAt: number,
  recoveredAt: number | null,
  graceMs = 1500,
): Verdict {
  const ops: Op[] = ["enqueue", "redeem"];
  const fails = samples.filter((s) => ops.includes(s.op) && (s.status >= 500 || s.status === 0));
  const byStatus: Record<string, number> = {};
  for (const f of fails) byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
  const dirty = fails.filter((f) => !CLEAN_CLOSED.has(f.status));
  const before = fails.filter((f) => f.t < faultAt - 250);
  const after = recoveredAt === null ? [] : fails.filter((f) => f.t > recoveredAt + graceMs);
  const pass =
    dirty.length === 0 && before.length === 0 && after.length === 0 && recoveredAt !== null;
  return {
    name: "fails closed (503) only during the gap",
    pass,
    detail: `failures by status ${JSON.stringify(byStatus)}; non-503/timeout ${dirty.length}, before fault ${before.length}, after recovery ${after.length}`,
  };
}

/** Held tickets (eligible before the fault) must all still redeem afterwards. */
export async function heldStillRedeem(t: Traffic): Promise<Verdict> {
  let ok = 0;
  const bad: number[] = [];
  for (const h of t.held) {
    let st = 0;
    for (let i = 0; i < 20 && st !== 200; i++) {
      st = await t.redeem(h, false);
      if (st !== 200) await sleep(500);
    }
    if (st === 200) ok++;
    else bad.push(st);
  }
  return {
    name: "tickets eligible before the fault still redeem",
    pass: t.held.length > 0 && ok === t.held.length,
    detail: `${ok}/${t.held.length} redeemed after recovery${bad.length ? ` (last statuses ${bad})` : ""}`,
  };
}

/**
 * Outbox consistency: PostgreSQL has exactly one `redeemed` outcome per qid the driver redeemed
 * first-time (an item can be admitted at most once).
 */
export function noDoubleAdmission(
  rows: { qid: string; n: number }[],
  driverQids: string[],
): Verdict {
  const dup = rows.filter((r) => r.n > 1);
  const driverSet = new Set(driverQids);
  const dupDriver = driverQids.length - driverSet.size;
  const missing = [...driverSet].filter((q) => !rows.some((r) => r.qid === q)).length;
  return {
    name: "no qid admitted twice",
    pass: dup.length === 0 && dupDriver === 0 && missing <= Math.ceil(driverQids.length * 0.02),
    detail: `${driverQids.length} first redeems; PG outcome rows ${rows.length}, duplicates ${dup.length}, driver duplicates ${dupDriver}, not yet in PG ${missing}`,
  };
}

/** First sample after `from` matching the predicate. */
export function firstAfter(
  samples: Sample[],
  from: number,
  pred: (s: Sample) => boolean,
): Sample | null {
  return samples.find((s) => s.t > from && pred(s)) ?? null;
}

/**
 * Joins `n` visitors (not recorded in the timeline) and returns their tickets. Call before T0; after
 * T0 + a few seconds `holdEligible` keeps the ones that are eligible aside, unredeemed.
 */
export async function joinCandidates(t: Traffic, n: number): Promise<Held[]> {
  const out: Held[] = [];
  for (let i = 0; i < n; i++) {
    const r = await t.join(false);
    if ("ticket" in r) out.push({ qid: r.qid, ticket: r.ticket });
  }
  return out;
}

/** One ticket-status call per candidate (the endpoint allows one per 30 s per qid). */
export async function holdEligible(t: Traffic, candidates: Held[]): Promise<void> {
  for (const h of candidates) if (await t.ticketEligible(h)) t.held.push(h);
}
