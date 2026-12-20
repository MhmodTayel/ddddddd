import type { LayoutBlock, LayoutBlockType, LayoutDoc } from "@flowgate/protocol";
import { Button } from "@heroui/react";
import { useState } from "react";
import {
  type DropItem,
  GridList,
  GridListItem,
  ListBox,
  ListBoxItem,
  useDragAndDrop,
} from "react-aria-components";
import { t } from "../i18n/index.ts";
import { blockSummary } from "../layout/blockInfo.ts";
import {
  addBlock,
  BLOCK_TYPES,
  blockLabel,
  findBlock,
  imageBlock,
  moveBlock,
  newBlock,
  nextBlockId,
  REGIONS,
  type Region,
  removeBlock,
  reorderRegion,
  updateBlock,
} from "../layout/draft.ts";
import { SelectField } from "../ui/controls.tsx";
import { IconGrip, IconLock } from "../ui/icons.tsx";
import { BlockInspector } from "./BlockInspector.tsx";

const BLOCK = "flowgate/block";
const TYPE = "flowgate/block-type";

const PLACEHOLDER_ASSET = {
  id: "placeholder",
  url: "/presets/hero-banner.webp",
  sha256: "0".repeat(64),
  mime: "image/webp",
  width: 1200,
  height: 400,
} as const;

/** Create a block of `type` (image / logo-strip start from a sample asset, replaced via upload). */
function makeBlock(doc: LayoutDoc, type: LayoutBlockType): LayoutBlock | null {
  if (!doc.page) return null;
  const id = nextBlockId(doc.page, type);
  if (type === "image") return imageBlock(id, { ...PLACEHOLDER_ASSET });
  if (type === "logo-strip") return { id, type, assets: [] };
  return newBlock(type, id);
}

function RegionList({
  region,
  doc,
  onChange,
  onInspect,
}: {
  region: Region;
  doc: LayoutDoc;
  onChange: (d: LayoutDoc) => void;
  onInspect: (id: string) => void;
}) {
  const items = doc.page?.[region] ?? [];
  const { dragAndDropHooks } = useDragAndDrop({
    getItems: (keys) => [...keys].map((k) => ({ [BLOCK]: String(k), "text/plain": String(k) })),
    acceptedDragTypes: [BLOCK, TYPE],
    getDropOperation: () => "move",
    onReorder: (e) =>
      onChange(
        reorderRegion(
          doc,
          region,
          [...e.keys].map(String),
          String(e.target.key),
          e.target.dropPosition === "before" ? "before" : "after",
        ),
      ),
    onInsert: async (e) => {
      let at = items.findIndex((b) => b.id === String(e.target.key));
      if (at < 0) at = items.length;
      if (e.target.dropPosition === "after") at += 1;
      let next = doc;
      for (const item of e.items as DropItem[]) {
        if (item.kind !== "text") continue;
        if (item.types.has(BLOCK)) {
          next = moveBlock(next, await item.getText(BLOCK), region, at++);
        } else if (item.types.has(TYPE)) {
          const b = makeBlock(next, (await item.getText(TYPE)) as LayoutBlockType);
          if (b) next = addBlock(next, region, b, at++);
        }
      }
      onChange(next);
    },
    onRootDrop: async (e) => {
      let next = doc;
      for (const item of e.items as DropItem[]) {
        if (item.kind !== "text") continue;
        if (item.types.has(BLOCK)) next = moveBlock(next, await item.getText(BLOCK), region, 999);
        else if (item.types.has(TYPE)) {
          const b = makeBlock(next, (await item.getText(TYPE)) as LayoutBlockType);
          if (b) next = addBlock(next, region, b);
        }
      }
      onChange(next);
    },
  });
  const L = t.layoutEditor;
  return (
    <section aria-label={L.regions[region]} className="flex flex-col gap-1.5">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
        {L.regions[region]}
      </h4>
      <GridList
        aria-label={L.regions[region]}
        items={items}
        dragAndDropHooks={dragAndDropHooks}
        selectionMode="none"
        renderEmptyState={() => (
          <p className="p-3 text-center text-xs text-muted">Drop a block here</p>
        )}
        className="flex min-h-16 flex-col gap-1.5 rounded-xl border border-dashed border-border p-1.5 data-[drop-target]:border-accent data-[drop-target]:bg-accent/5"
      >
        {(b) => (
          <GridListItem
            id={b.id}
            textValue={`${blockLabel(b.type)}: ${blockSummary(b)}`}
            className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2 py-1.5 text-sm outline-none data-[dragging]:opacity-40 data-[focus-visible]:ring-2 data-[focus-visible]:ring-accent data-[drop-target]:ring-2 data-[drop-target]:ring-accent"
          >
            <Button
              slot="drag"
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={`Drag ${blockLabel(b.type)}`}
            >
              <IconGrip />
            </Button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 font-medium">
                {blockLabel(b.type)}
                {b.type === "queue-status" ? (
                  <span
                    className="text-muted"
                    title={L.lockedBlock}
                    role="img"
                    aria-label={L.lockedBlock}
                  >
                    <IconLock />
                  </span>
                ) : null}
              </div>
              <div className="truncate text-xs text-muted">{blockSummary(b)}</div>
            </div>
            <Button
              size="sm"
              variant="outline"
              onPress={() => onInspect(b.id)}
              aria-label={`${L.inspect}: ${blockLabel(b.type)}`}
            >
              Edit
            </Button>
            {b.type !== "queue-status" ? (
              <Button
                size="sm"
                variant="ghost"
                onPress={() => onChange(removeBlock(doc, b.id))}
                aria-label={`${L.removeBlock}: ${blockLabel(b.type)}`}
              >
                {L.remove}
              </Button>
            ) : null}
          </GridListItem>
        )}
      </GridList>
    </section>
  );
}

export function BlocksEditor({
  doc,
  onChange,
}: {
  doc: LayoutDoc;
  onChange: (d: LayoutDoc) => void;
}) {
  const L = t.layoutEditor;
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [addTo, setAddTo] = useState<Region>("main");
  const { dragAndDropHooks: paletteDnd } = useDragAndDrop({
    getItems: (keys) => [...keys].map((k) => ({ [TYPE]: String(k), "text/plain": String(k) })),
    getAllowedDropOperations: () => ["copy"],
  });
  if (!doc.page) return null;
  const arr = doc.page.arrangement;
  const regions = arr === "single" ? REGIONS.filter((r) => r !== "aside") : REGIONS;
  const found = inspecting ? findBlock(doc, inspecting) : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold">{L.palette}</h3>
        <SelectField
          label={L.addTo}
          value={addTo}
          options={REGIONS.map((r) => ({ id: r, label: L.regions[r] }))}
          onChange={setAddTo}
        />
        <ListBox
          aria-label={L.palette}
          selectionMode="none"
          dragAndDropHooks={paletteDnd}
          onAction={(k) => {
            const b = makeBlock(doc, String(k) as LayoutBlockType);
            if (b) onChange(addBlock(doc, addTo, b));
          }}
          className="flex flex-col gap-1"
        >
          {BLOCK_TYPES.filter((b) => !b.locked).map((b) => (
            <ListBoxItem
              key={b.type}
              id={b.type}
              textValue={b.label}
              className="cursor-grab rounded-lg border border-border bg-surface px-3 py-1.5 text-sm outline-none hover:bg-default data-[dragging]:opacity-40 data-[focus-visible]:ring-2 data-[focus-visible]:ring-accent"
            >
              {b.label}
            </ListBoxItem>
          ))}
        </ListBox>
        <p className="text-xs text-muted">
          Press Enter on a block to add it, or drag it into a region. Reorder with the grip or the
          keyboard (focus a block, Enter → drag).
        </p>
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <SelectField
          label={L.arrangement}
          value={arr}
          options={(["single", "main-aside"] as const).map((id) => ({
            id,
            label: L.arrangements[id],
          }))}
          onChange={(arrangement) =>
            onChange({
              ...doc,
              page: { ...(doc.page as NonNullable<LayoutDoc["page"]>), arrangement },
            })
          }
          className="max-w-xs"
        />
        {regions.map((r) => (
          <RegionList key={r} region={r} doc={doc} onChange={onChange} onInspect={setInspecting} />
        ))}
      </div>
      <BlockInspector
        block={found?.block ?? null}
        onChange={(b) => onChange(updateBlock(doc, b))}
        onClose={() => setInspecting(null)}
      />
    </div>
  );
}
