import type { BlockPage, LayoutBlock, QueueUiState } from "@flowgate/protocol";

/** Blocks visible in `state`. The queue-status block is never hidden, whatever `visibleIn` says. */
export function visibleBlocks(blocks: LayoutBlock[], state: QueueUiState): LayoutBlock[] {
  return blocks.filter(
    (b) => b.type === "queue-status" || !b.visibleIn || b.visibleIn.includes(state),
  );
}

export const REGIONS = ["header", "main", "aside", "footer"] as const;
export type Region = (typeof REGIONS)[number];

export function allBlocks(page: BlockPage): LayoutBlock[] {
  return REGIONS.flatMap((r) => page[r]);
}

export function countQueueStatus(page: BlockPage): number {
  return allBlocks(page).filter((b) => b.type === "queue-status").length;
}
