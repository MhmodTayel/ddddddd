import { Fragment, type ReactNode } from "react";
import { type Inline, parseMarkdown } from "../layout/markdown.ts";

function renderInline(nodes: Inline[]): ReactNode {
  return nodes.flatMap((n, i) => {
    const key = `${n.t}-${i}`;
    switch (n.t) {
      case "text":
        return [<Fragment key={key}>{n.v}</Fragment>];
      case "bold":
        return [<strong key={key}>{renderInline(n.c)}</strong>];
      case "italic":
        return [<em key={key}>{renderInline(n.c)}</em>];
      case "link":
        return [
          <a
            key={key}
            href={n.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-accent underline underline-offset-2"
          >
            {renderInline(n.c)}
          </a>,
        ];
      default:
        return [];
    }
  });
}

/** Restricted Markdown → React elements. Never uses `dangerouslySetInnerHTML`. */
export function Markdown({ source }: { source: string }) {
  const blocks = parseMarkdown(source);
  return (
    <div className="space-y-2 text-sm leading-relaxed">
      {blocks.map((b, i) => {
        const key = `${b.t}-${i}`;
        if (b.t === "p") return <p key={key}>{renderInline(b.c)}</p>;
        const Tag = b.t === "ul" ? "ul" : "ol";
        return (
          <Tag
            key={key}
            className={`ms-5 space-y-1 ${b.t === "ul" ? "list-disc" : "list-decimal"}`}
          >
            {b.items.map((it, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed list
              <li key={j}>{renderInline(it)}</li>
            ))}
          </Tag>
        );
      })}
    </div>
  );
}
