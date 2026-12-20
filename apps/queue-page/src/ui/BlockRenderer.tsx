import type { LayoutBlock, QueueUiState } from "@flowgate/protocol";
import { Accordion, Alert, buttonVariants, Separator } from "@heroui/react";
import { visibleBlocks } from "../layout/blocks.ts";
import { safeLinkHref } from "../layout/markdown.ts";
import { Countdown } from "./Countdown.tsx";
import { startsInMs, useUi } from "./context.tsx";
import { AssetImage, Brand } from "./Logo.tsx";
import { Markdown } from "./Markdown.tsx";
import { StatusView } from "./StatusView.tsx";

const SPACER = { sm: "h-2", md: "h-5", lg: "h-10" } as const;
const HEADING = {
  1: "text-2xl font-bold tracking-tight",
  2: "text-xl font-semibold",
  3: "text-lg font-semibold",
} as const;

function Block({ block }: { block: LayoutBlock }) {
  const { text, ctrl } = useUi();
  switch (block.type) {
    case "queue-status":
      return <StatusView show={block.show} />;
    case "logo":
      return <Brand size={block.size} />;
    case "heading": {
      const Tag = `h${block.level}` as "h1" | "h2" | "h3";
      return <Tag className={HEADING[block.level]}>{text(block.text)}</Tag>;
    }
    case "text":
      return <Markdown source={text(block.markdown)} />;
    case "image": {
      const href = block.href ? safeLinkHref(block.href) : null;
      const img = (
        <AssetImage
          asset={block.asset}
          className={`h-auto w-full ${block.rounded ? "rounded-2xl" : ""}`}
        />
      );
      return href ? (
        <a href={href} target="_blank" rel="noopener noreferrer nofollow">
          {img}
        </a>
      ) : (
        img
      );
    }
    case "notice":
      return (
        <Alert status={block.status}>
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{text(block.title)}</Alert.Title>
            {block.body ? <Alert.Description>{text(block.body)}</Alert.Description> : null}
          </Alert.Content>
        </Alert>
      );
    case "countdown": {
      const ms = startsInMs(ctrl);
      return ms === null || ms <= 0 ? null : <Countdown ms={ms} />;
    }
    case "faq":
      return (
        <Accordion className="w-full">
          {block.items.slice(0, 20).map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static document order
            <Accordion.Item key={i} id={`faq-${block.id}-${i}`}>
              <Accordion.Heading>
                <Accordion.Trigger>
                  {text(item.q)}
                  <Accordion.Indicator />
                </Accordion.Trigger>
              </Accordion.Heading>
              <Accordion.Panel>
                <Accordion.Body>{text(item.a)}</Accordion.Body>
              </Accordion.Panel>
            </Accordion.Item>
          ))}
        </Accordion>
      );
    case "link-button": {
      const href = safeLinkHref(block.href);
      if (!href) return null;
      return (
        <a
          className={buttonVariants({ variant: block.variant })}
          href={href}
          target="_blank"
          rel="noopener noreferrer nofollow"
        >
          {text(block.label)}
        </a>
      );
    }
    case "logo-strip":
      return (
        <div className="space-y-2">
          {block.title ? (
            <p className="text-xs uppercase tracking-wider text-muted">{text(block.title)}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 opacity-80">
            {block.assets.slice(0, 12).map((a) => (
              <AssetImage key={a.id} asset={a} className="h-7 w-auto" />
            ))}
          </div>
        </div>
      );
    case "divider":
      return <Separator />;
    case "spacer":
      return <div className={SPACER[block.size]} aria-hidden="true" />;
  }
}

export function BlockList({ blocks, state }: { blocks: LayoutBlock[]; state: QueueUiState }) {
  const list = visibleBlocks(blocks, state);
  return (
    <>
      {list.map((b) => (
        <Block key={b.id} block={b} />
      ))}
    </>
  );
}
