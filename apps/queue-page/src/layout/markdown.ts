/**
 * Restricted Markdown (ADR-0018): paragraphs, `**bold**`, `_italic_`, `- ` / `1. ` lists and
 * `[text](https://…)` links. Everything else is literal text. Output is a plain AST that React
 * renders as elements: HTML is never interpreted, so `<script>` in the source is just text.
 */
export type Inline =
  | { t: "text"; v: string }
  | { t: "bold"; c: Inline[] }
  | { t: "italic"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type MdBlock =
  { t: "p"; c: Inline[] } | { t: "ul"; items: Inline[][] } | { t: "ol"; items: Inline[][] };

export function safeLinkHref(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" && url.hostname !== "" && !url.username && !url.password
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

const LINK = /^\[([^\]\n]{1,200})\]\(([^)\s]{1,2048})\)/;

export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    if (depth < 3) {
      if (rest.startsWith("**")) {
        const end = rest.indexOf("**", 2);
        if (end > 2) {
          flush();
          out.push({ t: "bold", c: parseInline(rest.slice(2, end), depth + 1) });
          i += end + 2;
          continue;
        }
      }
      if (rest[0] === "_") {
        const end = rest.indexOf("_", 1);
        if (end > 1) {
          flush();
          out.push({ t: "italic", c: parseInline(rest.slice(1, end), depth + 1) });
          i += end + 1;
          continue;
        }
      }
      if (rest[0] === "[") {
        const m = LINK.exec(rest);
        const href = m ? safeLinkHref(m[2] ?? "") : null;
        if (m && href) {
          flush();
          out.push({ t: "link", href, c: parseInline(m[1] ?? "", depth + 1) });
          i += m[0].length;
          continue;
        }
        if (m) {
          // Unsafe URL (javascript:, http:, data:…): keep only the label as plain text.
          text += m[1] ?? "";
          i += m[0].length;
          continue;
        }
      }
    }
    text += src[i];
    i += 1;
  }
  flush();
  return out;
}

export function parseMarkdown(src: string, maxChars = 4000): MdBlock[] {
  const lines = src.slice(0, maxChars).replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  let list: { kind: "ul" | "ol"; items: Inline[][] } | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ t: "p", c: parseInline(para.join(" ")) });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push({ t: list.kind, items: list.items });
    list = null;
  };
  for (const line of lines) {
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const kind = ul ? "ul" : "ol";
      if (list && list.kind !== kind) flushList();
      list ??= { kind, items: [] };
      list.items.push(parseInline((ul ?? ol)?.[1] ?? ""));
    } else if (line.trim() === "") {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line.trim());
    }
  }
  flushPara();
  flushList();
  return blocks;
}
