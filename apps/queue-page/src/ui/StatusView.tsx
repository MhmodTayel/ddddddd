import type { QueueStatusBlock } from "@flowgate/protocol";
import {
  Alert,
  Button,
  buttonVariants,
  Card,
  Checkbox,
  Chip,
  FieldError,
  Input,
  Label,
  Meter,
  ProgressBar,
  ProgressCircle,
  Skeleton,
  Spinner,
  TextField,
} from "@heroui/react";
import { type ReactNode, useState } from "react";
import type { QueueViewModel } from "../domain/viewModel.ts";
import { effectiveShow, etaMinutes, splitDuration } from "../domain/viewModel.ts";
import { pad2 } from "../i18n/index.ts";
import { Countdown } from "./Countdown.tsx";
import { useUi } from "./context.tsx";
import { useThrottled, useTween } from "./hooks.ts";
import { LazyLeaveButton as LeaveButton } from "./LazyLeave.tsx";
import { OrganiserNotice } from "./Small.tsx";
import { Turnstile } from "./Turnstile.tsx";

export type StatusShow = QueueStatusBlock["show"];
export const SHOW_ALL: StatusShow = {
  usersAhead: true,
  eta: true,
  progress: true,
  rate: true,
  lastUpdated: true,
};

export interface StatusViewProps {
  show?: StatusShow;
  /** Include the "leave the queue" button (HTML templates place it with their own slot). */
  includeLeave?: boolean;
  /** Include the organiser message alert (HTML templates have a `notice` slot). */
  includeMessage?: boolean;
}

const TAZKARTI_URL =
  (import.meta.env.VITE_TAZKARTI_URL as string | undefined) ?? "https://tazkarti.com";

function StateChip({ vm }: { vm: QueueViewModel }) {
  const { t } = useUi();
  switch (vm.kind) {
    case "prequeue":
      return (
        <Chip color="accent" variant="soft">
          {t.pre.chip}
        </Chip>
      );
    case "drawing":
      return (
        <Chip color="accent" variant="soft">
          {t.drawing.chip}
        </Chip>
      );
    case "waiting":
      return (
        <Chip color="success" variant="soft">
          <span className="fg-flow-dot me-1.5 inline-block size-1.5 rounded-full bg-success" />
          {t.queue.live}
        </Chip>
      );
    case "paused":
      return (
        <Chip color="warning" variant="soft">
          {t.paused.chip}
        </Chip>
      );
    case "your_turn":
      return (
        <Chip color="success" variant="primary">
          {t.turn.chip}
        </Chip>
      );
    case "expired":
      return (
        <Chip color="danger" variant="soft">
          {t.expired.chip}
        </Chip>
      );
    case "ended":
      return (
        <Chip color="default" variant="soft">
          {t.ended.chip}
        </Chip>
      );
    case "error_offline":
      return (
        <Chip color="warning" variant="soft">
          {t.offline.chip}
        </Chip>
      );
    case "challenge":
      return (
        <Chip color="accent" variant="soft">
          {vm.status === "invite" ? t.invite.chip : t.challenge.chip}
        </Chip>
      );
  }
}

function Frame({ vm, children }: { vm: QueueViewModel; children: ReactNode }) {
  return (
    <Card className="p-4">
      <Card.Content className="space-y-5">
        <div className="flex items-center justify-between gap-3">
          <StateChip vm={vm} />
        </div>
        {children}
      </Card.Content>
    </Card>
  );
}

function PreQueue() {
  const { copy, t, ctrl } = useUi();
  const vm = ctrl.vm;
  if (vm.kind !== "prequeue") return null;
  return (
    <>
      <div>
        <p className="mb-3 text-sm text-muted">{t.pre.opensIn}</p>
        {vm.msUntilStart === null ? (
          <p className="text-lg font-semibold">{t.pre.noStart}</p>
        ) : (
          <Countdown ms={vm.msUntilStart} />
        )}
      </div>
      <Alert status="accent">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{copy("prequeue.title")}</Alert.Title>
          <Alert.Description>{copy("prequeue.body")}</Alert.Description>
        </Alert.Content>
      </Alert>
    </>
  );
}

function Drawing() {
  const { copy, t } = useUi();
  return (
    <div className="flex flex-col items-center gap-4 py-4 text-center" aria-busy="true">
      <Spinner size="lg" color="accent" />
      <div>
        <h2 className="text-xl font-semibold">{copy("drawing.title")}</h2>
        <p className="mt-1 text-sm text-muted">{t.drawing.body}</p>
      </div>
      <Skeleton className="h-3 w-48 rounded-full" />
      <Skeleton className="h-3 w-32 rounded-full" />
    </div>
  );
}

function Ring({ value, ahead, label }: { value: number; ahead: number; label: string }) {
  const { fmt, t } = useUi();
  const shown = useTween(ahead);
  return (
    <div className="relative grid place-items-center">
      <ProgressCircle aria-label={t.queue.progress} value={value} size="lg">
        <ProgressCircle.Track className="size-44 sm:size-48">
          <ProgressCircle.TrackCircle />
          <ProgressCircle.FillCircle />
        </ProgressCircle.Track>
      </ProgressCircle>
      <div className="absolute inset-0 grid place-items-center px-6 text-center">
        <div>
          <div className="tnum text-4xl font-bold">{fmt(shown)}</div>
          <div className="text-sm text-muted">{label}</div>
        </div>
      </div>
    </div>
  );
}

function ProgressRow({ value }: { value: number }) {
  const { t } = useUi();
  return (
    <ProgressBar value={value} className="w-full">
      <Label>{t.queue.progress}</Label>
      <ProgressBar.Output />
      <ProgressBar.Track>
        <ProgressBar.Fill />
      </ProgressBar.Track>
    </ProgressBar>
  );
}

function LiveRegion({ text }: { text: string }) {
  // aria-live="polite", updated at most once every 30 s (doc 45 §2.7).
  const announced = useThrottled(text, 30_000);
  return (
    <div className="sr-only" aria-live="polite" role="status">
      {announced}
    </div>
  );
}

function Waiting({ show, includeLeave }: { show: StatusShow; includeLeave: boolean }) {
  const { ctrl, t, fmt, copy, lang } = useUi();
  const vm = ctrl.vm;
  if (vm.kind !== "waiting") return null;
  const eta = etaMinutes(vm.etaSec);
  const etaText =
    eta === null
      ? t.queue.etaUnknown
      : eta === 0
        ? t.queue.etaSoon
        : t.queue.etaValue(t.queue.minutes(eta, fmt(eta)));
  const ago =
    ctrl.lastUpdateMs === null
      ? null
      : Math.max(0, Math.round((ctrl.nowMs - ctrl.lastUpdateMs) / 1000));
  const body = copy("waiting.body");
  const announce = !ctrl.info.showUsersAhead
    ? ""
    : vm.usersAhead === 0
      ? t.queue.announceSoon
      : vm.usersAhead === 1
        ? t.queue.announceOne
        : t.queue.announce(fmt(vm.usersAhead));
  void lang;
  return (
    <>
      <div className="flex flex-col items-center gap-4 py-2">
        {show.usersAhead ? (
          <Ring
            value={vm.progress}
            ahead={vm.usersAhead}
            label={vm.usersAhead === 1 ? t.queue.aheadSingle : copy("waiting.title")}
          />
        ) : null}
        {show.progress ? <ProgressRow value={vm.progress} /> : null}
        {body ? <p className="text-center text-sm text-muted">{body}</p> : null}
      </div>
      {show.eta || show.rate ? (
        <div className={`grid gap-3 ${show.eta && show.rate ? "grid-cols-2" : "grid-cols-1"}`}>
          {show.eta ? (
            <Card variant="secondary">
              <Card.Content>
                <div className="text-xs text-muted">{t.queue.eta}</div>
                <div className="text-lg font-semibold">{etaText}</div>
              </Card.Content>
            </Card>
          ) : null}
          {show.rate ? (
            <Card variant="secondary">
              <Card.Content>
                <div className="text-xs text-muted">{t.queue.rate}</div>
                <div className="tnum text-lg font-semibold">
                  {t.queue.rateValue(fmt(Math.round(vm.ratePerMin)))}
                </div>
              </Card.Content>
            </Card>
          ) : null}
        </div>
      ) : null}
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{copy("waiting.dontClose")}</Alert.Description>
        </Alert.Content>
      </Alert>
      <div className="flex items-center justify-between gap-3 text-xs text-muted">
        <span>
          {show.lastUpdated && ago !== null
            ? ago < 2
              ? t.queue.updatedNow
              : t.queue.updated(t.queue.secondsShort(fmt(ago)))
            : null}
        </span>
        {includeLeave ? <LeaveButton /> : null}
      </div>
      <LiveRegion text={announce} />
    </>
  );
}

function Paused({ show, includeLeave }: { show: StatusShow; includeLeave: boolean }) {
  const { ctrl, copy, t, lang } = useUi();
  const vm = ctrl.vm;
  if (vm.kind !== "paused") return null;
  const adminText = vm.message ? vm.message[lang] || vm.message.en : "";
  return (
    <>
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{copy("paused.title")}</Alert.Title>
          <Alert.Description>{adminText || copy("paused.body")}</Alert.Description>
        </Alert.Content>
      </Alert>
      {show.progress ? <ProgressRow value={vm.progress} /> : null}
      {includeLeave ? (
        <div className="flex justify-end">
          <LeaveButton />
        </div>
      ) : null}
      <span className="sr-only">{t.paused.chip}</span>
    </>
  );
}

function YourTurn() {
  const { ctrl, copy, t, lang } = useUi();
  const vm = ctrl.vm;
  if (vm.kind !== "your_turn") return null;
  const { h, m, s } = splitDuration(vm.msLeft);
  const left = `${pad2(lang, h * 60 + m)}:${pad2(lang, s)}`;
  const err =
    ctrl.redeemError === "busy"
      ? t.turn.retryBusy
      : ctrl.redeemError === "paused"
        ? t.turn.retryPaused
        : ctrl.redeemError
          ? t.turn.retryGeneric
          : null;
  return (
    <div className="flex flex-col items-center gap-4 py-4 text-center">
      <div className="fg-halo grid size-24 place-items-center rounded-full bg-success/15">
        <div className="fg-check grid size-16 place-items-center rounded-full bg-success text-success-foreground">
          <svg
            width="34"
            height="34"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        </div>
      </div>
      <div>
        <h2 className="text-3xl font-bold tracking-tight">{copy("yourTurn.title")}</h2>
        <p className="mt-1 text-muted">{copy("yourTurn.body")}</p>
      </div>
      <Meter value={vm.windowLeftPct} color="success" className="w-full" aria-label={t.turn.within}>
        <Label>{t.turn.within}</Label>
        <Meter.Output>
          <span className="tnum font-semibold">{left}</span>
        </Meter.Output>
        <Meter.Track>
          <Meter.Fill />
        </Meter.Track>
      </Meter>
      {err ? (
        <Alert status="warning" className="w-full text-start">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{err}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <Button
        variant="primary"
        size="lg"
        className="w-full"
        isPending={ctrl.redeeming}
        onPress={ctrl.actions.redeem}
      >
        {ctrl.redeeming ? t.turn.busy : copy("yourTurn.cta")}
      </Button>
      <p className="text-xs text-muted">{t.turn.note}</p>
    </div>
  );
}

function Expired() {
  const { copy, t, ctrl } = useUi();
  return (
    <div className="space-y-4">
      <Alert status="danger">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{copy("expired.title")}</Alert.Title>
          <Alert.Description>{copy("expired.body")}</Alert.Description>
        </Alert.Content>
      </Alert>
      <Button variant="primary" className="w-full" onPress={ctrl.actions.requeue}>
        {t.expired.cta}
      </Button>
    </div>
  );
}

function Ended() {
  const { copy, t } = useUi();
  return (
    <div className="space-y-4">
      <Alert status="default">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{copy("ended.title")}</Alert.Title>
          <Alert.Description>{copy("ended.body")}</Alert.Description>
        </Alert.Content>
      </Alert>
      <a className={`${buttonVariants({ variant: "secondary" })} w-full`} href={TAZKARTI_URL}>
        {t.ended.cta}
      </a>
    </div>
  );
}

function Offline() {
  const { ctrl, copy, t, fmt } = useUi();
  const vm = ctrl.vm;
  if (vm.kind !== "error_offline") return null;
  const fatal = vm.reason === "fatal";
  const login = fatal && vm.code === "ROOM_REQUIRES_LOGIN";
  const fatalTitle = login ? t.offline.loginTitle : t.offline.fatalTitle;
  const fatalBody = login ? t.offline.loginBody : t.offline.fatalBody;
  return (
    <div className="space-y-4" data-error-code={fatal ? (vm.code ?? undefined) : undefined}>
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{fatal ? fatalTitle : copy("offline.title")}</Alert.Title>
          <Alert.Description>{fatal ? fatalBody : t.offline.body}</Alert.Description>
        </Alert.Content>
      </Alert>
      {vm.lastUsersAhead !== null && ctrl.info.showUsersAhead ? (
        <p className="text-center text-sm text-muted">{t.offline.last(fmt(vm.lastUsersAhead))}</p>
      ) : null}
      {fatal ? (
        <Button variant="primary" className="w-full" onPress={ctrl.actions.retry}>
          {t.offline.retry}
        </Button>
      ) : (
        <div className="flex justify-center">
          <Spinner color="warning" />
        </div>
      )}
    </div>
  );
}

/** Join gate: invite code entry (invite-only rooms) and the "notify me" opt-in. */
function InviteGate() {
  const { ctrl, t } = useUi();
  const { gate } = ctrl;
  const [code, setCode] = useState("");
  const [notify, setNotify] = useState(false);
  const [touched, setTouched] = useState(false);
  const missing = gate.needsCode && code.trim() === "";
  const error = touched && missing ? t.invite.required : gate.error ? t.invite[gate.error] : "";
  const submit = () => {
    setTouched(true);
    if (missing) return;
    ctrl.actions.submitGate({ code: gate.needsCode ? code : undefined, notify });
  };
  return (
    <form
      className="flex flex-col gap-4 py-2"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div>
        <h2 className="text-xl font-semibold">
          {gate.needsCode ? t.invite.title : t.invite.notifyTitle}
        </h2>
        <p className="mt-1 text-sm text-muted">
          {gate.needsCode ? t.invite.body : t.invite.notifyBody}
        </p>
      </div>
      {gate.needsCode ? (
        <TextField
          fullWidth
          isRequired
          isInvalid={error !== ""}
          value={code}
          onChange={setCode}
          name="invite"
          autoComplete="off"
        >
          <Label>{t.invite.label}</Label>
          <Input dir="ltr" placeholder={t.invite.placeholder} className="font-mono" />
          <FieldError>{error}</FieldError>
        </TextField>
      ) : gate.error ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t.invite[gate.error]}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {gate.notifyOffered ? (
        <div className="space-y-1">
          <Checkbox isSelected={notify} onChange={setNotify}>
            <Checkbox.Content>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              {t.invite.notify}
            </Checkbox.Content>
          </Checkbox>
          <p className="text-xs text-muted">{t.invite.notifyHint}</p>
        </div>
      ) : null}
      <Button type="submit" variant="primary" className="w-full">
        {t.invite.join}
      </Button>
    </form>
  );
}

function Challenge() {
  const { ctrl, t } = useUi();
  const vm = ctrl.vm;
  if (vm.kind !== "challenge") return null;
  if (vm.status === "invite") return <InviteGate />;
  const captcha = vm.status === "captcha";
  return (
    <div className="flex flex-col items-center gap-4 py-4 text-center" aria-busy={!captcha}>
      {captcha ? null : ctrl.powProgress === null ? (
        <Spinner size="lg" color="accent" />
      ) : (
        <ProgressBar
          value={ctrl.powProgress}
          aria-label={t.challenge.progress}
          className="w-full max-w-xs"
        >
          <ProgressBar.Track>
            <ProgressBar.Fill />
          </ProgressBar.Track>
        </ProgressBar>
      )}
      <div>
        <h2 className="text-xl font-semibold">
          {captcha ? t.challenge.captchaTitle : t.challenge.title}
        </h2>
        <p className="mt-1 text-sm text-muted">
          {captcha ? t.challenge.captchaBody : t.challenge.body}
        </p>
      </div>
      {captcha ? (
        <Turnstile captcha={ctrl.info.captcha} onToken={ctrl.actions.submitCaptcha} />
      ) : null}
    </div>
  );
}

/** The live queue widget. Phase changes cross-fade (A5) because `key` remounts the body. */
export function StatusView({
  show: showProp = SHOW_ALL,
  includeLeave = true,
  includeMessage = true,
}: StatusViewProps) {
  const { ctrl, t } = useUi();
  const vm = ctrl.vm;
  // RoomInfo.showUsersAhead=false: never show the number of people ahead (progress + ETA only).
  const show = effectiveShow(showProp, ctrl.info.showUsersAhead);
  const body = (() => {
    switch (vm.kind) {
      case "prequeue":
        return <PreQueue />;
      case "drawing":
        return <Drawing />;
      case "waiting":
        return <Waiting show={show} includeLeave={includeLeave} />;
      case "paused":
        return <Paused show={show} includeLeave={includeLeave} />;
      case "your_turn":
        return <YourTurn />;
      case "expired":
        return <Expired />;
      case "ended":
        return <Ended />;
      case "error_offline":
        return <Offline />;
      case "challenge":
        return <Challenge />;
    }
  })();
  const welcome =
    ctrl.welcomeBack &&
    (vm.kind === "waiting" ||
      vm.kind === "prequeue" ||
      vm.kind === "paused" ||
      vm.kind === "drawing" ||
      vm.kind === "your_turn");
  const showMessage =
    includeMessage &&
    vm.message &&
    vm.kind !== "paused" &&
    vm.kind !== "ended" &&
    vm.kind !== "your_turn";
  return (
    <div className="space-y-4" data-state={vm.kind}>
      {welcome ? (
        <Alert status="success" className="fg-phase">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t.welcomeBack.title}</Alert.Title>
            <Alert.Description>{t.welcomeBack.body}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {showMessage ? <OrganiserNotice /> : null}
      <div key={vm.kind} className="fg-phase">
        <Frame vm={vm}>{body}</Frame>
      </div>
    </div>
  );
}
