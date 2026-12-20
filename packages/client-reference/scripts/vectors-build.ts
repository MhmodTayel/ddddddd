import {
  b64uEncode,
  backoffDelayMs,
  COHORT_SPACE,
  computePosition,
  FIFO_BASE,
  nextPollDelayMs,
  POW_PARAMS,
  powDigest,
  type RoomStateDoc,
  solvePow,
  type TicketClaims,
} from "@flowgate/protocol";
import {
  ed25519FromSeed,
  encryptKey,
  jwks,
  leadingZeroBits,
  signState,
  signTicket,
} from "@flowgate/protocol/node";
import { evaluateQueue } from "../src/status.ts";

const fill = (start: number, n = 32): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const RID = "derby-2026";
const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;

function state(over: Partial<RoomStateDoc> = {}): RoomStateDoc {
  return {
    v: 100,
    rid: RID,
    phase: "queue",
    startsAt: "2027-01-15T18:00:00.000Z",
    theta: FIFO_BASE + 50,
    revealKey: null,
    cohortN: 1000,
    admittedCohort: 1000,
    admittedSeq: 50,
    rateTargetPerMin: 600,
    rateObservedPerMin: 0,
    usersAheadCap: null,
    pollAfterSec: 10,
    message: null,
    layoutRef: null,
    issuedAt: NOW_MS - 2000,
    ...over,
  };
}

/**
 * Deterministic conformance vectors for the native apps (Swift/Kotlin). Every value is fixed (seeded
 * Ed25519 keys, fixed AES-GCM IV, canonical PoW solutions), so ports can reproduce all of it.
 * Complements packages/protocol/test/vectors/protocol.json (hashes, cookies, admission tokens).
 */
export function buildVectors() {
  const key = ed25519FromSeed(fill(0x01), "k-2026-01");
  const other = ed25519FromSeed(fill(0x41), "k-unknown");
  const sign = { kid: key.kid, privateKey: key.privateKey };
  const jwk = jwks([key]);
  const revealKey = b64uEncode(fill(0x80));
  const iv = fill(0xa0, 12);

  const ticket = (over: Partial<TicketClaims> = {}): TicketClaims => ({
    rid: RID,
    qid: "Yip1UmUJ20ZNVsi957y61-",
    k: FIFO_BASE + 120,
    tgt: "https://tazkarti.com/book/derby",
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 3600,
    ph: "q",
    ...over,
  });
  const st = state();
  const tamper = (jws: string): string => {
    const [h, p, s] = jws.split(".") as [string, string, string];
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    payload.rid = "other-room";
    return `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
  };
  const wrongAlg = (jws: string): string => {
    const [, p, s] = jws.split(".") as [string, string, string];
    const h = Buffer.from(
      JSON.stringify({ alg: "none", kid: key.kid, typ: "flowgate-ticket+jws" }),
    ).toString("base64url");
    return `${h}.${p}.${s}`;
  };
  const goodTicket = signTicket(ticket(), sign);
  const goodState = signState(st, sign);

  const verification = [
    { name: "valid FIFO ticket", kind: "ticket", token: goodTicket, ok: true, claims: ticket() },
    { name: "valid state", kind: "state", token: goodState, ok: true, claims: st },
    {
      name: "expired ticket",
      kind: "ticket",
      token: signTicket(ticket({ exp: NOW_SEC - 1 }), sign),
      ok: false,
      error: "expired",
    },
    {
      name: "state token presented as ticket",
      kind: "ticket",
      token: goodState,
      ok: false,
      error: "bad_typ",
    },
    {
      name: "ticket token presented as state",
      kind: "state",
      token: goodTicket,
      ok: false,
      error: "bad_typ",
    },
    {
      name: "signed by a key that is not in the JWKS",
      kind: "ticket",
      token: signTicket(ticket(), { kid: other.kid, privateKey: other.privateKey }),
      ok: false,
      error: "unknown_kid",
    },
    {
      name: "payload tampered after signing",
      kind: "ticket",
      token: tamper(goodTicket),
      ok: false,
      error: "bad_signature",
    },
    { name: "alg none", kind: "ticket", token: wrongAlg(goodTicket), ok: false, error: "bad_alg" },
    {
      name: "two segments only",
      kind: "ticket",
      token: goodTicket.split(".").slice(0, 2).join("."),
      ok: false,
      error: "malformed",
    },
  ];

  // ---- ke (commit-reveal) ----
  const keCases = [0, 1, 1_407_374_883_553_280, COHORT_SPACE - 1].map((k) => ({
    k,
    ke: encryptKey(k, revealKey, iv),
  }));

  // ---- eligibility / ETA from state + k ----
  const rows: { name: string; k: number | null; state: RoomStateDoc; ticketExp?: number }[] = [
    { name: "FIFO, not eligible, uses target rate", k: FIFO_BASE + 120, state: st },
    {
      name: "FIFO, observed rate preferred",
      k: FIFO_BASE + 120,
      state: state({ rateObservedPerMin: 300 }),
    },
    { name: "FIFO eligible exactly at theta", k: FIFO_BASE + 50, state: st },
    { name: "FIFO eligible below theta", k: FIFO_BASE + 10, state: st },
    {
      name: "cohort, nobody admitted yet",
      k: COHORT_SPACE / 2,
      state: state({ theta: -1, cohortN: 1000, admittedCohort: 0, admittedSeq: 0 }),
    },
    {
      name: "cohort, partly admitted",
      k: COHORT_SPACE / 4,
      state: state({ theta: 1000, cohortN: 1000, admittedCohort: 100, admittedSeq: 0 }),
    },
    {
      name: "cohort eligible",
      k: 500,
      state: state({ theta: 1000, cohortN: 1000, admittedCohort: 100, admittedSeq: 0 }),
    },
    {
      name: "usersAheadCap clamps both number and ETA",
      k: FIFO_BASE + 5000,
      state: state({ usersAheadCap: 200 }),
    },
    {
      name: "zero rate: no ETA",
      k: FIFO_BASE + 120,
      state: state({ rateTargetPerMin: 0, rateObservedPerMin: 0 }),
    },
    {
      name: "pre-queue: no position (D10)",
      k: COHORT_SPACE / 3,
      state: state({ phase: "pre", theta: -1, cohortN: 0, admittedCohort: 0, admittedSeq: 0 }),
    },
    { name: "queue but k unknown (reveal key not published)", k: null, state: st },
    { name: "paused", k: FIFO_BASE + 120, state: state({ phase: "paused" }) },
    { name: "ended (post)", k: FIFO_BASE + 120, state: state({ phase: "post" }) },
    { name: "ticket expired while waiting", k: FIFO_BASE + 120, state: st, ticketExp: NOW_SEC - 1 },
  ];
  const eligibility = rows.map((r) => {
    const ticketExp = r.ticketExp ?? NOW_SEC + 3600;
    return {
      name: r.name,
      k: r.k,
      state: r.state,
      ticketExp,
      nowMs: NOW_MS,
      position: r.k === null ? null : computePosition(r.k, r.state),
      status: evaluateQueue({ ticketExp, k: r.k, state: r.state, nowMs: NOW_MS }),
    };
  });

  // ---- PoW ----
  const pow = [
    { nonce: "ICEiIyQlJicoKSorLC0uLw", diff: 4 },
    { nonce: "AAECAwQFBgcICQoLDA0ODw", diff: 6 },
    { nonce: "8PHy8_T19vf4-fr7_P3-_w", diff: 5 },
  ].map(({ nonce, diff }) => {
    const solution = solvePow(nonce, diff);
    return {
      nonce,
      diff,
      solution,
      digestHex: hex(powDigest(nonce, solution)),
      leadingZeroBits: leadingZeroBits(powDigest(nonce, solution)),
      // scrypt input is the UTF-8 string "<nonce>:<solution>", salt "flowgate-pow"
      notSolutions: ["", "01", "-1"],
    };
  });

  // ---- native-queue responses ----
  const enqueueUrl = `https://queue.tazkarti.com/v1/rooms/${RID}/enqueue`;
  const okBody = { code: "QUEUE_REQUIRED", rid: RID, enqueueUrl };
  const nativeQueue = [
    {
      name: "connector native-queue response",
      status: 403,
      headers: { "x-flowgate-queue": RID },
      body: okBody,
      expect: { rid: RID, enqueueUrl },
    },
    {
      name: "header names are case-insensitive",
      status: 403,
      headers: { "X-FlowGate-Queue": RID },
      body: okBody,
      expect: { rid: RID, enqueueUrl },
    },
    {
      name: "403 from the app's own backend",
      status: 403,
      headers: {},
      body: { error: "forbidden" },
      expect: null,
    },
    {
      name: "header without the body code",
      status: 403,
      headers: { "x-flowgate-queue": RID },
      body: { code: "FORBIDDEN" },
      expect: null,
    },
    {
      name: "rid in header and body must agree",
      status: 403,
      headers: { "x-flowgate-queue": "other" },
      body: okBody,
      expect: null,
    },
    {
      name: "wrong status",
      status: 200,
      headers: { "x-flowgate-queue": RID },
      body: okBody,
      expect: null,
    },
    {
      name: "non-object body",
      status: 403,
      headers: { "x-flowgate-queue": RID },
      body: "nope",
      expect: null,
    },
  ];

  // ---- polling schedule ----
  const polling = {
    nextPollDelayMs: [
      { pollAfterSec: 10, random: 0, ms: nextPollDelayMs(10, () => 0) },
      { pollAfterSec: 10, random: 0.5, ms: nextPollDelayMs(10, () => 0.5) },
      { pollAfterSec: 10, random: 0.999, ms: nextPollDelayMs(10, () => 0.999) },
      { pollAfterSec: 0, random: 0.5, ms: nextPollDelayMs(0, () => 0.5) },
    ],
    backoffDelayMs: [1, 2, 3, 4, 5, 6, 10].map((failures) => ({
      failures,
      random: 0.5,
      ms: backoffDelayMs(failures, () => 0.5),
    })),
  };

  return {
    description:
      "FlowGate native-client conformance vectors. Generated by scripts/gen-vectors.ts. Do not edit by hand.",
    constants: {
      rid: RID,
      nowSec: NOW_SEC,
      nowMs: NOW_MS,
      powParams: POW_PARAMS,
      powSalt: "flowgate-pow",
    },
    files: {
      "jws-verification.json": { jwks: jwk, nowSec: NOW_SEC, cases: verification },
      "ke.json": { revealKey, cases: keCases },
      "eligibility.json": { cases: eligibility },
      "pow.json": { params: POW_PARAMS, cases: pow },
      "native-queue.json": { cases: nativeQueue },
      "polling.json": polling,
    },
  };
}
