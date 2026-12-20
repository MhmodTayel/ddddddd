import {
  LAYOUT_SCHEMA_VERSION,
  type LayoutBlock,
  type LayoutDoc,
  type LocalizedText,
  type ThemeTokens,
} from "@flowgate/protocol";

export const PUBLISHED_AT = "2026-12-20T00:00:00.000Z";

/** Shorthand for an `{en, ar}` text. */
export const t = (en: string, ar: string): LocalizedText => ({ en, ar });

export const STATUS_ALL = {
  usersAhead: true,
  eta: true,
  progress: true,
  rate: false,
  lastUpdated: true,
} as const;

export const statusBlock = (id = "status", visibleIn?: undefined): LayoutBlock => ({
  id,
  type: "queue-status",
  show: { ...STATUS_ALL },
  ...(visibleIn ? { visibleIn } : {}),
});

type DocInit = Omit<
  LayoutDoc,
  "schema" | "version" | "defaultLocale" | "locales" | "publishedAt" | "theme"
> & { theme: ThemeTokens };

export function doc(init: DocInit): LayoutDoc {
  return {
    schema: LAYOUT_SCHEMA_VERSION,
    version: 1,
    defaultLocale: "en",
    locales: ["en", "ar"],
    publishedAt: PUBLISHED_AT,
    ...init,
  };
}
