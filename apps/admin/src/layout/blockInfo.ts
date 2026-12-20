import type { LayoutBlock, LocalizedText } from "@flowgate/protocol";

const text = (t: LocalizedText | undefined) => t?.en ?? t?.ar ?? "";

/** One-line summary of a block for the structure list. */
export function blockSummary(b: LayoutBlock): string {
  switch (b.type) {
    case "queue-status":
      return Object.entries(b.show)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(", ");
    case "logo":
      return `Size ${b.size}`;
    case "heading":
      return `H${b.level} · ${text(b.text)}`;
    case "text":
      return text(b.markdown).slice(0, 70);
    case "image":
      return `${b.asset.width}×${b.asset.height}`;
    case "notice":
      return `${b.status} · ${text(b.title)}`;
    case "countdown":
      return "Counts down to the start time";
    case "faq":
      return `${b.items.length} question${b.items.length === 1 ? "" : "s"}`;
    case "link-button":
      return `${text(b.label)} → ${b.href}`;
    case "logo-strip":
      return `${b.assets.length} logo${b.assets.length === 1 ? "" : "s"}`;
    case "divider":
      return "Horizontal line";
    case "spacer":
      return `Size ${b.size}`;
  }
}
