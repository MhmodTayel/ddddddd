/**
 * FlowGate waiting-room layout contract (ARCHITECT-OWNED, ADR-0018).
 *
 * A room's look is a published, immutable, versioned `LayoutDoc` (JSON) served from the assets
 * origin behind Cloudflare. The queue page renders it; it never executes customer code.
 *
 * Three authoring modes in the admin console produce the same document:
 *  - "theme":   default FlowGate layout + brand tokens, logo, background, copy overrides
 *  - "blocks":  drag-and-drop page built from the allowlisted blocks below
 *  - "html":    an uploaded HTML/CSS template, sanitized server-side; NO JavaScript.
 *               Live queue widgets are mounted into <flowgate-slot name="..."> elements.
 */

export const LAYOUT_SCHEMA_VERSION = 1 as const;

export type LayoutLocale = "en" | "ar";
/** Every customer-written text is localized. A missing locale falls back to the room default. */
export type LocalizedText = Partial<Record<LayoutLocale, string>>;

/** UI states of the queue page (doc 45 §3). Blocks can be shown only in some states. */
export type QueueUiState =
  | "prequeue"
  | "drawing"
  | "waiting"
  | "paused"
  | "your_turn"
  | "expired"
  | "ended"
  | "error_offline"
  | "challenge";

/** An uploaded, re-encoded, content-addressed asset on the assets origin. */
export interface AssetRef {
  id: string;
  /** Absolute https URL on the assets origin (immutable; path contains the sha256). */
  url: string;
  sha256: string;
  mime: "image/webp" | "image/avif" | "image/png" | "image/jpeg" | "image/svg+xml";
  width: number;
  height: number;
  alt?: LocalizedText;
}

/** CSS colours are validated server-side: `#rrggbb`, `#rrggbbaa` or `oklch(L C H[/ a])` only. */
export type CssColor = string;

export interface ThemeColors {
  accent: CssColor;
  accentForeground?: CssColor;
  background?: CssColor;
  surface?: CssColor;
  foreground?: CssColor;
  /** Secondary text (HeroUI --muted). Must reach 4.5:1 on background and surface (finding #44). */
  muted?: CssColor;
  success?: CssColor;
}

export interface ThemeTokens {
  colorScheme: "system" | "light" | "dark";
  light: ThemeColors;
  dark?: ThemeColors;
  radius: "none" | "sm" | "md" | "lg" | "xl";
  /** Allowlisted, self-hosted font stacks only (no third-party font CSS). */
  font: "default" | "inter" | "ibm-plex-sans-arabic" | "cairo" | "tajawal";
}

export interface Branding {
  logo?: AssetRef;
  logoDark?: AssetRef;
  favicon?: AssetRef;
  /** Shows "Powered by FlowGate". */
  showPoweredBy: boolean;
  background?: {
    color?: CssColor;
    image?: AssetRef;
    imageDark?: AssetRef;
    fit: "cover" | "contain" | "tile";
    position: "center" | "top" | "bottom";
    /** 0..0.9 scrim over the image to keep text contrast. */
    overlay: number;
    /** Blur radius in px, 0..24. */
    blur: number;
  };
}

/**
 * Copy keys that may be overridden. Values may contain placeholders written as `{name}`:
 * {usersAhead} {eta} {eventName} {startsAt} {timeLeft} {queueId}. Unknown placeholders are rejected.
 */
export type CopyKey =
  | "page.title"
  | "event.name"
  | "prequeue.title"
  | "prequeue.body"
  | "drawing.title"
  | "waiting.title"
  | "waiting.body"
  | "waiting.dontClose"
  | "paused.title"
  | "paused.body"
  | "yourTurn.title"
  | "yourTurn.body"
  | "yourTurn.cta"
  | "expired.title"
  | "expired.body"
  | "ended.title"
  | "ended.body"
  | "offline.title"
  | "leave.confirm";

export type CopyOverrides = Partial<Record<CopyKey, LocalizedText>>;

// ---------- blocks ("blocks" mode) ----------

interface BlockBase {
  /** Unique within the document. */
  id: string;
  /** Omit for "all states". */
  visibleIn?: QueueUiState[];
}

/**
 * The live queue widget (position, progress, ETA, your-turn button, etc.).
 * REQUIRED exactly once in "blocks" mode, cannot be removed or hidden.
 */
export interface QueueStatusBlock extends BlockBase {
  type: "queue-status";
  show: {
    usersAhead: boolean;
    eta: boolean;
    progress: boolean;
    rate: boolean;
    lastUpdated: boolean;
  };
}
export interface LogoBlock extends BlockBase {
  type: "logo";
  size: "sm" | "md" | "lg";
}
export interface HeadingBlock extends BlockBase {
  type: "heading";
  text: LocalizedText;
  level: 1 | 2 | 3;
}
/** Restricted Markdown: paragraphs, **bold**, _italic_, lists, links (https, allowlisted hosts). */
export interface TextBlock extends BlockBase {
  type: "text";
  markdown: LocalizedText;
}
export interface ImageBlock extends BlockBase {
  type: "image";
  asset: AssetRef;
  href?: string;
  rounded: boolean;
}
export interface NoticeBlock extends BlockBase {
  type: "notice";
  status: "default" | "accent" | "success" | "warning" | "danger";
  title: LocalizedText;
  body?: LocalizedText;
}
export interface CountdownBlock extends BlockBase {
  type: "countdown";
  /** Counts down to the room's startsAt (from the state doc). */
  target: "startsAt";
}
export interface FaqBlock extends BlockBase {
  type: "faq";
  items: { q: LocalizedText; a: LocalizedText }[];
}
export interface LinkButtonBlock extends BlockBase {
  type: "link-button";
  label: LocalizedText;
  href: string;
  variant: "primary" | "secondary" | "tertiary" | "ghost";
}
export interface LogoStripBlock extends BlockBase {
  type: "logo-strip";
  title?: LocalizedText;
  assets: AssetRef[];
}
export interface DividerBlock extends BlockBase {
  type: "divider";
}
export interface SpacerBlock extends BlockBase {
  type: "spacer";
  size: "sm" | "md" | "lg";
}

export type LayoutBlock =
  | QueueStatusBlock
  | LogoBlock
  | HeadingBlock
  | TextBlock
  | ImageBlock
  | NoticeBlock
  | CountdownBlock
  | FaqBlock
  | LinkButtonBlock
  | LogoStripBlock
  | DividerBlock
  | SpacerBlock;

export type LayoutBlockType = LayoutBlock["type"];

export interface BlockPage {
  /** Desktop arrangement; mobile always stacks header → main → aside → footer. */
  arrangement: "single" | "main-aside";
  header: LayoutBlock[];
  main: LayoutBlock[];
  aside: LayoutBlock[];
  footer: LayoutBlock[];
}

// ---------- html template ("html" mode) ----------

/** Names of the live widgets an HTML template can host via <flowgate-slot name="...">. */
export type SlotName =
  | "queue-status" // required
  | "countdown"
  | "notice" // live organiser message from the state doc
  | "language-switch"
  | "leave-button"
  | "queue-id";

export interface HtmlTemplate {
  /**
   * Sanitized HTML body fragment per locale (falls back to the default locale).
   * Text placeholders: {{copy.<CopyKey>}} and the `{name}` placeholders of CopyKey.
   * Allowed: structural/text tags, <img> from the assets origin, <a href="https://allowlisted">,
   * class/id/lang/dir/aria-* attributes. Removed: <script>, <style>, <iframe>, <form>, <object>,
   * inline event handlers, `style` attributes, javascript:/data: URLs.
   */
  html: LocalizedText;
  /**
   * Sanitized CSS, scoped server-side under `.fg-custom`. No @import, no external url();
   * url() only to the assets origin; no `position: fixed` covering the status slot.
   */
  css: string;
  slots: SlotName[];
}

// ---------- the document ----------

export type LayoutMode = "theme" | "blocks" | "html";

export interface LayoutDoc {
  schema: typeof LAYOUT_SCHEMA_VERSION;
  /** Stable layout id and immutable published version. */
  layoutId: string;
  version: number;
  name: string;
  mode: LayoutMode;
  defaultLocale: LayoutLocale;
  locales: LayoutLocale[];
  theme: ThemeTokens;
  branding: Branding;
  copy: CopyOverrides;
  /** Present iff mode === "blocks". */
  page?: BlockPage;
  /** Present iff mode === "html". */
  template?: HtmlTemplate;
  publishedAt: string; // ISO-8601
}

/** Hard limits enforced by the admin API at publish time (and re-checked by the renderer). */
export const LAYOUT_LIMITS = {
  docBytes: 64 * 1024,
  htmlBytesPerLocale: 48 * 1024,
  cssBytes: 32 * 1024,
  blocksPerRegion: 20,
  blocksTotal: 40,
  faqItems: 20,
  logoStripAssets: 12,
  textChars: 4000,
  imageBytes: 400 * 1024,
  backgroundBytes: 600 * 1024,
  imageMaxPx: 2560,
} as const;

/** Every layout must render these; the publisher rejects documents that hide them. */
export const REQUIRED_SLOTS: readonly SlotName[] = ["queue-status"] as const;
