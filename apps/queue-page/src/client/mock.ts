import {
  type ChallengeResponse,
  COHORT_SPACE,
  type EnqueueRequest,
  type RedeemResponse,
  type RoomStateDoc,
  type TicketClaims,
} from "@flowgate/protocol";
import { blocksSample, htmlSample } from "../layout/samples/index.ts";
import { startPolling } from "./poller.ts";
import {
  type EnqueueResult,
  QueueApiError,
  type QueueClient,
  type QueueTicket,
  type RoomInfo,
  type SubscribeHandlers,
  type Unsubscribe,
} from "./types.ts";

export type MockScenario = "normal" | "paused" | "ended" | "expired" | "offline" | "captcha";

export interface MockConfig {
  /** Virtual seconds relative to T0 at page load (negative = before the start). */
  startOffsetSec: number;
  /** Virtual seconds per real second. */
  speed: number;
  /** People ahead of the visitor right after the draw. */
  ahead: number;
  ratePerMin: number;
  cohortN: number;
  bookingWindowSec: number;
  /** Virtual seconds after T0 that the reveal key takes (the "draw"). */
  drawSec: number;
  /** For paused / ended / offline: virtual seconds after T0 at which it kicks in. */
  eventAtSec: number;
  scenario: MockScenario;
  pollAfterSec: number;
  layout: "default" | "blocks" | "html";
}

export const DEFAULT_MOCK: MockConfig = {
  startOffsetSec: -30,
  speed: 1,
  ahead: 1284,
  ratePerMin: 600,
  cohortN: 20_000,
  bookingWindowSec: 600,
  drawSec: 2,
  eventAtSec: 8,
  scenario: "normal",
  pollAfterSec: 2,
  layout: "default",
};

export function mockConfigFromParams(params: URLSearchParams): MockConfig {
  const num = (name: string, fallback: number) => {
    const v = Number(params.get(name));
    return params.has(name) && Number.isFinite(v) ? v : fallback;
  };
  const layout = params.get("layout");
  const scenario = params.get("scenario") as MockScenario | null;
  return {
    ...DEFAULT_MOCK,
    startOffsetSec: num("t", DEFAULT_MOCK.startOffsetSec),
    speed: Math.max(0.1, num("speed", 1)),
    ahead: num("ahead", DEFAULT_MOCK.ahead),
    ratePerMin: num("rate", DEFAULT_MOCK.ratePerMin),
    bookingWindowSec: num("window", DEFAULT_MOCK.bookingWindowSec),
    eventAtSec: num("at", DEFAULT_MOCK.eventAtSec),
    scenario:
      scenario && ["normal", "paused", "ended", "expired", "offline", "captcha"].includes(scenario)
        ? scenario
        : "normal",
    layout: layout === "blocks" || layout === "html" ? layout : "default",
  };
}

const MOCK_INFO: RoomInfo = {
  title: { en: "Egypt vs Morocco", ar: "مصر ضد المغرب" },
  venue: {
    en: "Cairo International Stadium · Fri 9 Jan, 21:00",
    ar: "استاد القاهرة الدولي · الجمعة ٩ يناير، ٢١:٠٠",
  },
  bookingWindowSec: 600,
};

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Simulated room: pre-queue countdown → T0 draw → θ advancing → your turn. No crypto involved. */
export class MockQueueClient implements QueueClient {
  private readonly epochMs: number;

  constructor(
    private readonly config: MockConfig = DEFAULT_MOCK,
    private readonly now: () => number = Date.now,
    epochMs?: number,
  ) {
    this.epochMs = epochMs ?? now();
  }

  /** Virtual seconds since T0 (negative before the start). */
  private virtualSec(): number {
    return this.config.startOffsetSec + ((this.now() - this.epochMs) / 1000) * this.config.speed;
  }

  /** The visitor's mock sort key: exactly `ahead` people are in front right after the draw. */
  private get mockK(): number {
    const { ahead, cohortN } = this.config;
    return Math.floor((ahead / cohortN) * COHORT_SPACE) + 1;
  }

  async getRoomInfo(): Promise<RoomInfo> {
    return { ...MOCK_INFO, bookingWindowSec: this.config.bookingWindowSec };
  }

  async getLayout(): Promise<unknown> {
    const origin =
      typeof location === "undefined" ? "https://assets.mock.example" : location.origin;
    if (this.config.layout === "blocks") return blocksSample(origin);
    if (this.config.layout === "html") return htmlSample(origin);
    return null;
  }

  async getState(): Promise<RoomStateDoc> {
    return this.stateAt(this.virtualSec());
  }

  stateAt(vt: number): RoomStateDoc {
    const c = this.config;
    if (c.scenario === "offline" && vt >= c.eventAtSec) {
      throw new QueueApiError("NETWORK", "mock: network down");
    }
    const startsAt = new Date(this.now() - (vt / c.speed) * 1000).toISOString();
    let phase: RoomStateDoc["phase"] = vt < 0 ? "pre" : "queue";
    if (c.scenario === "ended" && vt >= c.eventAtSec) phase = "post";
    // paused: the admission counter freezes at the moment of the pause.
    const frozen = c.scenario === "paused" && vt >= c.eventAtSec;
    if (frozen) phase = "paused";
    const effective = frozen ? c.eventAtSec : vt;
    const admitted = Math.min(
      c.cohortN,
      Math.max(0, Math.floor((c.ratePerMin / 60) * (effective - c.drawSec))),
    );
    const revealed = vt >= c.drawSec;
    return {
      v: Math.floor(vt) + 1000,
      rid: "mock-room",
      phase,
      startsAt,
      theta: revealed ? Math.floor((admitted / c.cohortN) * COHORT_SPACE) + 2 : 0,
      revealKey: revealed ? "mock-reveal-key" : null,
      cohortN: revealed ? c.cohortN : 0,
      admittedCohort: admitted,
      admittedSeq: 0,
      rateTargetPerMin: c.ratePerMin,
      rateObservedPerMin: revealed && !frozen ? Math.round(c.ratePerMin * 0.96) : 0,
      usersAheadCap: null,
      pollAfterSec: c.pollAfterSec,
      message:
        phase === "paused"
          ? {
              en: "Sales resume at 21:30 Cairo time.",
              ar: "يستأنف البيع الساعة ٢١:٣٠ بتوقيت القاهرة.",
            }
          : null,
      layoutRef: this.config.layout === "default" ? null : `mock-${this.config.layout}@1`,
      issuedAt: this.now(),
    };
  }

  async challenge(): Promise<ChallengeResponse> {
    return { challenge: "mock.challenge.jws", algo: "scrypt-lz" };
  }

  async solveChallenge(): Promise<string> {
    // No PoW in the mock (and no crypto): small delay so the "checking" state is visible.
    await new Promise((r) => setTimeout(r, 400));
    return "mock-solution";
  }

  async enqueue(rid: string, req: EnqueueRequest): Promise<EnqueueResult> {
    if (this.config.scenario === "captcha" && !req.captchaToken) {
      throw new QueueApiError("CAPTCHA_REQUIRED", "mock: captcha required");
    }
    const vt = this.virtualSec();
    const nowSec = Math.floor(this.now() / 1000);
    const claims: TicketClaims = {
      rid,
      qid: "GX74F2KMOCK0000000000A",
      ke: "mock-ke",
      tgt: "https://tazkarti.example/book",
      iat: nowSec,
      exp: nowSec + 6 * 3600,
      ph: vt < 0 ? "pre" : "q",
    };
    const jws = `${b64url('{"alg":"EdDSA","kid":"mock","typ":"flowgate-ticket+jws"}')}.${b64url(JSON.stringify(claims))}.mock`;
    return {
      ticket: jws,
      qid: claims.qid,
      phase: claims.ph,
      stateUrl: "mock",
      existing: false,
      claims,
    };
  }

  async resolveSortKey(_ticket: QueueTicket, state: RoomStateDoc): Promise<number | null> {
    return state.revealKey ? this.mockK : null;
  }

  async redeem(): Promise<RedeemResponse> {
    if (this.config.scenario === "expired") {
      throw new QueueApiError("ELIGIBILITY_EXPIRED", "mock: window expired");
    }
    return { redirectUrl: "#booked", admissionToken: "mock-admission", expiresIn: 120 };
  }

  async cancel(): Promise<void> {}

  subscribe(_rid: string, handlers: SubscribeHandlers): Unsubscribe {
    return startPolling({ fetchState: async () => this.getState() }, handlers);
  }
}
