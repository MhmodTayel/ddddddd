import type { LayoutBlock, LocalizedText } from "@flowgate/protocol";
import { getLang, t } from "../i18n/index.ts";

const text = (v: LocalizedText | undefined) =>
  (getLang() === "ar" ? (v?.ar ?? v?.en) : (v?.en ?? v?.ar)) ?? "";

/** One-line summary of a block for the structure list. */
export function blockSummary(b: LayoutBlock): string {
  switch (b.type) {
    case "queue-status":
      return Object.entries(b.show)
        .filter(([, v]) => v)
        .map(([k]) => t.blocks.show[k] ?? k)
        .join(", ");
    case "logo":
      return t.blocks.summary.size(t.blocks.sizes[b.size]);
    case "heading":
      return `H${b.level} · ${text(b.text)}`;
    case "text":
      return text(b.markdown).slice(0, 70);
    case "image":
      return `${b.asset.width}×${b.asset.height}`;
    case "notice":
      return `${b.status} · ${text(b.title)}`;
    case "countdown":
      return t.blocks.summary.countdown;
    case "faq":
      return t.blocks.summary.questions(b.items.length);
    case "link-button":
      return `${text(b.label)} → ${b.href}`;
    case "logo-strip":
      return t.blocks.summary.logos(b.assets.length);
    case "divider":
      return t.blocks.summary.divider;
    case "spacer":
      return t.blocks.summary.size(t.blocks.sizes[b.size]);
  }
}
