/** English copy (doc 45 §7). Function entries receive already locale-formatted numbers. */
export const en = {
  pageTitle: "FlowGate · Tazkarti waiting room",
  forTazkarti: "for Tazkarti",
  poweredBy: "Powered by FlowGate",
  switchLang: "العربية",
  switchLangLabel: "Switch to Arabic",
  brandAria: "FlowGate for Tazkarti",

  pre: {
    chip: "Pre-queue",
    opensIn: "Sales open in",
    h: "hours",
    m: "min",
    s: "sec",
    title: "You're in. Keep this page open.",
    body: "When sales open, everyone here gets a random place in line. Arriving earlier or refreshing does not change your chance.",
    step1: "Stay on this page",
    step1d: "Your place is saved on this device, even if you refresh.",
    step2: "Random draw at the start",
    step2d: "Fair for everyone who arrived before the start.",
    step3: "Your turn",
    step3d: (min: string) => `You'll have ${min} to start booking.`,
    qid: "Queue ID",
    copy: "Copy",
    copied: "Copied",
    noStart: "The start time will be announced soon.",
  },

  drawing: {
    chip: "Drawing",
    title: "Drawing places…",
    body: "Sales just opened. We are giving everyone a random place in line.",
  },

  queue: {
    live: "In queue",
    ahead: "people ahead of you",
    aheadSingle: "person ahead of you",
    progress: "Your progress",
    eta: "Estimated wait",
    etaValue: (min: string) => `about ${min}`,
    etaSoon: "any moment now",
    etaUnknown: "calculating…",
    minutes: (_n: number, f: string) => `${f} min`,
    rate: "Admission rate",
    rateValue: (n: string) => `≈ ${n} / min`,
    updated: (s: string) => `Updated ${s} ago`,
    updatedNow: "Updated just now",
    secondsShort: (n: string) => `${n} s`,
    save: "Don't close or refresh: your place is saved.",
    leave: "Leave the queue",
    announce: (n: string) => `${n} people ahead of you`,
    announceOne: "1 person ahead of you",
    announceSoon: "You are almost there",
  },

  leave: {
    title: "Leave the queue?",
    body: "You will lose your place and have to join again at the back.",
    confirm: "Leave the queue",
    cancel: "Stay in line",
  },

  paused: {
    chip: "Paused",
    title: "Sales are paused. You keep your place.",
    body: "Nothing to do: this page continues on its own when sales resume.",
  },

  turn: {
    chip: "Admitted",
    title: "It's your turn!",
    body: "Your booking window is open.",
    within: "Start booking within",
    cta: "Continue to booking",
    busy: "Taking you to booking…",
    note: "Tickets are limited per account.",
    retryBusy: "Booking is very busy right now. Please try again in a moment.",
    retryPaused: "Sales were just paused. Your place is safe; try again shortly.",
    retryGeneric: "Something went wrong. Please try again.",
  },

  expired: {
    chip: "Expired",
    title: "Your booking window expired",
    body: "You did not start booking in time, so this place was released to the next person.",
    cta: "Join the queue again",
  },

  ended: {
    chip: "Closed",
    title: "This sale has ended",
    body: "Thank you for waiting. Check Tazkarti for upcoming events.",
    left: "You left the queue.",
    cta: "Back to Tazkarti",
  },

  offline: {
    chip: "Reconnecting",
    title: "Reconnecting… your place is safe",
    body: "We lost the connection. This page keeps trying and will continue automatically.",
    last: (n: string) => `Last known: ${n} people ahead of you`,
    fatalTitle: "We couldn't put you in the queue",
    fatalBody: "Please reload this page. If it keeps happening, try again in a few minutes.",
    loginTitle: "Please log in to join this queue",
    loginBody: "Log in to your Tazkarti account, then open this queue again from the booking page.",
    retry: "Try again",
  },

  challenge: {
    chip: "Joining",
    title: "Checking your browser…",
    body: "This takes a few seconds. Please keep this page open.",
    captchaTitle: "One quick check",
    captchaBody: "Please confirm that you are human to join the queue.",
    verify: "I'm human (demo)",
    progress: "Browser check",
    captchaUnavailable: "The verification could not be loaded. Please reload the page.",
  },

  invite: {
    chip: "Invite only",
    title: "This sale is by invitation",
    body: "Enter the invite code you received to join the queue. Each code can be used once.",
    label: "Invite code",
    placeholder: "e.g. ABCD-1234",
    join: "Join the queue",
    required: "Enter your invite code to join.",
    invalid:
      "This invite code or link was not accepted. Check it and try again. It may already have been used or have expired.",
    notifyTitle: "Join the queue",
    notifyBody: "Choose whether you want a heads-up before your turn.",
    notify: "Notify me when my turn is near",
    notifyHint: "Sent to your Tazkarti account. You need to be logged in.",
  },

  welcomeBack: {
    title: "Welcome back",
    body: "Your place in the queue is kept.",
  },

  footer: {
    mock: "Demo mode: simulated room",
  },
};

export type Copy = typeof en;
