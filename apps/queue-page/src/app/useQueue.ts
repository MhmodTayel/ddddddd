import type { LayoutDoc, RoomStateDoc } from "@flowgate/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clearPersisted, loadPersisted, savePersisted } from "../client/storage.ts";
import {
  QueueApiError,
  type QueueClient,
  type QueueTicket,
  type RoomInfo,
} from "../client/types.ts";
import {
  DEFAULT_FLAGS,
  deriveViewModel,
  type LocalFlags,
  updateFlags,
} from "../domain/viewModel.ts";
import { DEFAULT_LAYOUT } from "../layout/defaults.ts";
import { safeLayout } from "../layout/validate.ts";
import type { QueueController, RedeemError } from "./controller.ts";

const fallbackInfo = (rid: string): RoomInfo => ({
  rid,
  title: { en: "Waiting room", ar: "غرفة الانتظار" },
  venue: null,
  startsAt: null,
  defaultLocale: "en",
  identityPolicy: "none",
  access: "public",
  notifyAvailable: false,
  captcha: null,
  bookingWindowSec: 600,
  showUsersAhead: true,
  configVersion: 0,
});

/** After this long without a layout we render the default one rather than a blank page. */
const LAYOUT_TIMEOUT_MS = 2500;
const OFFLINE_AFTER_FAILURES = 2;

function idempotencyKey(rid: string): string {
  const k = `flowgate:idem:${rid}`;
  try {
    let v = localStorage.getItem(k);
    if (!v) {
      v = crypto.randomUUID();
      localStorage.setItem(k, v);
    }
    return v;
  } catch {
    return crypto.randomUUID();
  }
}

export function useQueue(client: QueueClient, rid: string, target: string): QueueController {
  const [info, setInfo] = useState<RoomInfo>(() => fallbackInfo(rid));
  const [ticket, setTicket] = useState<QueueTicket | null>(
    () => loadPersisted(rid, Date.now())?.ticket ?? null,
  );
  const [state, setState] = useState<RoomStateDoc | null>(null);
  const [k, setK] = useState<number | null>(null);
  const [flags, setFlags] = useState<LocalFlags>(() => {
    const p = loadPersisted(rid, Date.now());
    return {
      ...DEFAULT_FLAGS,
      initialAhead: p?.initialAhead ?? null,
      eligibleAtMs: p?.eligibleAtMs ?? null,
    };
  });
  const [lastUpdateMs, setLastUpdateMs] = useState<number | null>(null);
  const [layout, setLayout] = useState<LayoutDoc>(DEFAULT_LAYOUT);
  const [layoutReady, setLayoutReady] = useState(false);
  const [welcomeBack, setWelcomeBack] = useState(false);
  const [powProgress, setPowProgress] = useState<number | null>(null);
  const statusFetchedFor = useRef<string | null>(null);
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<RedeemError>(null);
  const [nowMs, setNowMs] = useState(Date.now());
  const offsetRef = useRef(0); // serverNow - clientNow
  const joinAttempt = useRef(0);
  const [captchaToken, setCaptchaToken] = useState<string | undefined>();
  const [joinNonce, setJoinNonce] = useState(0);
  const layoutRefLoaded = useRef<string | null | undefined>(undefined);

  const patch = useCallback((p: Partial<LocalFlags>) => setFlags((f) => ({ ...f, ...p })), []);

  // Clock tick (server-aligned).
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now() + offsetRef.current), 500);
    return () => clearInterval(id);
  }, []);

  // Room info (title, venue, booking window).
  useEffect(() => {
    let live = true;
    client
      .getRoomInfo(rid)
      .then((i) => {
        if (!live) return;
        setInfo(i);
        patch({ bookingWindowSec: i.bookingWindowSec });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, rid, patch]);

  // State polling (also without a ticket: a finished room must say so).
  useEffect(() => {
    return client.subscribe(rid, {
      onState: (doc) => {
        const clientNow = Date.now();
        if (Number.isFinite(doc.issuedAt) && Math.abs(doc.issuedAt - clientNow) < 24 * 3600_000) {
          offsetRef.current = doc.issuedAt - clientNow;
        }
        setState(doc);
        setLastUpdateMs(clientNow + offsetRef.current);
        setFlags((f) => (f.offline ? { ...f, offline: false } : f));
      },
      onError: (error, failures) => {
        if (error instanceof QueueApiError && error.code === "ROOM_ENDED") {
          patch({ ended: true });
        } else if (failures >= OFFLINE_AFTER_FAILURES) {
          patch({ offline: true });
        }
      },
    });
  }, [client, rid, patch]);

  // Layout: (re)load when the state's layoutRef changes. Any failure → default layout.
  const layoutRef = state?.layoutRef;
  useEffect(() => {
    if (layoutRef === undefined) return;
    if (layoutRefLoaded.current === layoutRef) return;
    layoutRefLoaded.current = layoutRef;
    if (layoutRef === null) {
      setLayout(DEFAULT_LAYOUT);
      setLayoutReady(true);
      return;
    }
    const ctrl = new AbortController();
    client
      .getLayout(layoutRef, ctrl.signal)
      .then((raw) => setLayout(safeLayout(raw)))
      .catch(() => setLayout(DEFAULT_LAYOUT))
      .finally(() => setLayoutReady(true));
    return () => ctrl.abort();
  }, [client, layoutRef]);
  useEffect(() => {
    const id = setTimeout(() => setLayoutReady(true), LAYOUT_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, []);

  // Join: no ticket → challenge (PoW) → enqueue.
  useEffect(() => {
    if (ticket || flags.ended || flags.cancelled || flags.fatalError) return;
    // joinNonce re-runs the effect after a retry / captcha token.
    void joinNonce;
    const attempt = ++joinAttempt.current;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      try {
        patch({ joinStatus: "checking" });
        const challenge = await client.challenge(rid);
        setPowProgress(0);
        const solution = await client.solveChallenge(challenge, (pct) => {
          if (attempt === joinAttempt.current) setPowProgress(pct);
        });
        setPowProgress(null);
        const res = await client.enqueue(rid, {
          challenge: challenge.challenge,
          solution,
          captchaToken,
          target,
          idempotencyKey: idempotencyKey(rid),
          locale: document.documentElement.lang === "ar" ? "ar" : "en",
        });
        if (attempt !== joinAttempt.current) return;
        const t: QueueTicket = { jws: res.ticket, claims: res.claims };
        savePersisted(rid, { ticket: t, initialAhead: null, eligibleAtMs: null });
        setFlags((f) => ({
          ...f,
          offline: false,
          eligibilityExpired: false,
          joinStatus: "checking",
        }));
        setWelcomeBack(res.existing === true);
        setTicket(t);
      } catch (e) {
        setPowProgress(null);
        if (attempt !== joinAttempt.current) return;
        const code = e instanceof QueueApiError ? e.code : "NETWORK";
        if (code === "CAPTCHA_REQUIRED") patch({ joinStatus: "captcha" });
        else if (code === "ROOM_ENDED") patch({ ended: true });
        else if (code === "NETWORK" || code === "RATE_LIMITED" || code === "ROOM_NOT_OPEN") {
          patch({ offline: code === "NETWORK" });
          const after =
            e instanceof QueueApiError && e.retryAfterSec ? e.retryAfterSec * 1000 : 3000;
          retryTimer = setTimeout(() => setJoinNonce((n) => n + 1), after);
        } else patch({ fatalError: code });
      }
    })();
    return () => clearTimeout(retryTimer);
  }, [
    client,
    rid,
    target,
    ticket,
    joinNonce,
    captchaToken,
    flags.ended,
    flags.cancelled,
    flags.fatalError,
    patch,
  ]);

  // Sort key: FIFO from the claims, cohort via `ke` + reveal key (null before T0).
  useEffect(() => {
    if (!ticket || k !== null || !state) return;
    let live = true;
    client
      .resolveSortKey(ticket, state)
      .then((v) => live && setK(v))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, ticket, k, state]);

  // Sticky flags (queue size at draw, first-eligible time) + persistence.
  useEffect(() => {
    if (!state || !ticket) return;
    setFlags((f) => {
      const next = updateFlags(f, state, k, Date.now() + offsetRef.current);
      if (next !== f) {
        savePersisted(rid, {
          ticket,
          initialAhead: next.initialAhead,
          eligibleAtMs: next.eligibleAtMs,
        });
      }
      return next;
    });
  }, [state, k, ticket, rid]);

  // Booking deadline (finding #30): ask the server once when we become eligible. Failure keeps
  // the local estimate (`eligibleAtMs + window`). `eligibleUntil` is Redis TIME; `nowMs` is
  // already aligned to server time through the state's `issuedAt`, so the two compare directly.
  const eligibleSince = flags.eligibleAtMs;
  const qid = ticket?.claims.qid ?? null;
  useEffect(() => {
    if (!ticket || qid === null || eligibleSince === null) return;
    if (statusFetchedFor.current === qid) return;
    statusFetchedFor.current = qid;
    client
      .getTicketStatus(rid, ticket)
      .then((st) => {
        if (
          st.eligible &&
          typeof st.eligibleUntil === "number" &&
          Number.isFinite(st.eligibleUntil)
        ) {
          patch({ eligibleUntilMs: st.eligibleUntil });
        }
      })
      .catch(() => {});
  }, [client, rid, ticket, qid, eligibleSince, patch]);

  const vm = useMemo(
    () => deriveViewModel({ ticket: ticket?.claims ?? null, k, state, nowMs, flags }),
    [ticket, k, state, nowMs, flags],
  );

  const redeem = useCallback(async () => {
    if (!ticket || redeeming) return;
    setRedeeming(true);
    setRedeemError(null);
    try {
      const res = await client.redeem(rid, ticket);
      window.location.assign(res.redirectUrl);
    } catch (e) {
      const code = e instanceof QueueApiError ? e.code : "NETWORK";
      if (code === "ELIGIBILITY_EXPIRED") patch({ eligibilityExpired: true });
      else if (code === "ROOM_PAUSED") setRedeemError("paused");
      else if (code === "RATE_LIMITED" || code === "NOT_YET_ELIGIBLE") setRedeemError("busy");
      else setRedeemError("generic");
    } finally {
      setRedeeming(false);
    }
  }, [client, rid, ticket, redeeming, patch]);

  const leave = useCallback(async () => {
    if (ticket) await client.cancel(rid, ticket).catch(() => {});
    clearPersisted(rid);
    patch({ cancelled: true });
  }, [client, rid, ticket, patch]);

  const requeue = useCallback(() => {
    clearPersisted(rid);
    statusFetchedFor.current = null;
    setWelcomeBack(false);
    setTicket(null);
    setK(null);
    setRedeemError(null);
    setCaptchaToken(undefined);
    setFlags((f) => ({
      ...DEFAULT_FLAGS,
      bookingWindowSec: f.bookingWindowSec,
    }));
    setJoinNonce((n) => n + 1);
  }, [rid]);

  const retry = useCallback(() => {
    setFlags((f) => ({ ...f, fatalError: null }));
    setJoinNonce((n) => n + 1);
  }, []);

  const submitCaptcha = useCallback((token: string) => {
    setCaptchaToken(token);
    setJoinNonce((n) => n + 1);
  }, []);

  return {
    vm,
    info,
    state,
    queueId: ticket?.claims.qid ?? null,
    nowMs,
    lastUpdateMs,
    redeeming,
    redeemError,
    welcomeBack,
    powProgress,
    layout,
    layoutReady,
    actions: { redeem, leave, requeue, retry, submitCaptcha },
  };
}
