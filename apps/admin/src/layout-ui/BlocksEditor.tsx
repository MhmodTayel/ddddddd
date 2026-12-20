import type { LayoutBlock, LayoutBlockType, LayoutDoc } from "@flowgate/protocol";
import { Button } from "@heroui/react";
import { useRef, useState } from "react";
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
  allBlocks,
  BLOCK_TYPES,
  blockLabel,
  type ChangeOpts,
  findBlock,
  imageBlock,
  moveBlock,
  newBlock,
  nextBlockId,
  REGIONS,
  type Region,
  regionsFor,
  removeBlock,
  reorderRegion,
  stepBlock,
  updateBlock,
} from "../layout/draft.ts";
import { SelectField } from "../ui/controls.tsx";
import { IconArrowDown, IconArrowUp, IconGrip, IconLock, IconPlus } from "../ui/icons.tsx";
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

const D: ChangeOpts = { discrete: true };

function RegionList({
  region,
  doc,
  onChange,
  onInspect,
  onAnnounce,
  onAddHere,
}: {
  region: Region;
  doc: LayoutDoc;
  onChange: (d: LayoutDoc, o?: ChangeOpts) => void;
  onInspect: (id: string) => void;
  onAnnounce: (msg: string) => void;
  onAddHere: (r: Region) => void;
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
        D,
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
      onChange(next, D);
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
      onChange(next, D);
    },
  });
  const L = t.layoutEditor;
  const step = (b: LayoutBlock, dir: -1 | 1) => {
    const r = stepBlock(doc, b.id, dir);
    if (!r) return;
    onChange(r.doc, D);
    onAnnounce(L.moved(blockLabel(b.type), r.position, r.size, L.regions[r.region]));
  };
  const edge = (b: LayoutBlock, dir: -1 | 1) => stepBlock(doc, b.id, dir) === null;
  // Alt+↑/↓ on a focused block (row or any control inside it) moves it.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const id = (e.target as HTMLElement).closest("[data-key]")?.getAttribute("data-key");
    const b = items.find((x) => x.id === id);
    if (!b) return;
    e.preventDefault();
    step(b, e.key === "ArrowUp" ? -1 : 1);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: keyboard shortcut host; items are focusable
    <section aria-label={L.regions[region]} className="flex flex-col gap-1.5" onKeyDown={onKeyDown}>
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
        {L.regions[region]}
      </h4>
      <GridList
        aria-label={L.regions[region]}
        items={items}
        dragAndDropHooks={dragAndDropHooks}
        selectionMode="none"
        renderEmptyState={() => (
          <div className="flex flex-col items-center gap-2 p-3 text-center">
            <p className="text-xs text-muted">{L.regionEmpty(L.regions[region])}</p>
            <p className="text-xs text-muted">{L.dropBlock}</p>
            <Button size="sm" variant="outline" onPress={() => onAddHere(region)}>
              {L.addHere}
            </Button>
          </div>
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
              aria-label={L.drag(blockLabel(b.type))}
            >
              <IconGrip />
            </Button>
            <div className="flex shrink-0 flex-col">
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                className="size-5 min-w-0"
                aria-label={L.moveUp(blockLabel(b.type))}
                isDisabled={edge(b, -1)}
                onPress={() => step(b, -1)}
              >
                <IconArrowUp />
              </Button>
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                className="size-5 min-w-0"
                aria-label={L.moveDown(blockLabel(b.type))}
                isDisabled={edge(b, 1)}
                onPress={() => step(b, 1)}
              >
                <IconArrowDown />
              </Button>
            </div>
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
              {L.edit}
            </Button>
            {b.type !== "queue-status" ? (
              <Button
                size="sm"
                variant="ghost"
                onPress={() => onChange(removeBlock(doc, b.id), D)}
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
  onChange: (d: LayoutDoc, o?: ChangeOpts) => void;
}) {
  const L = t.layoutEditor;
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const palette = useRef<HTMLDivElement>(null);
  const [addTo, setAddTo] = useState<Region>("main");
  const { dragAndDropHooks: paletteDnd } = useDragAndDrop({
    getItems: (keys) => [...keys].map((k) => ({ [TYPE]: String(k), "text/plain": String(k) })),
    getAllowedDropOperations: () => ["copy"],
  });
  if (!doc.page) return null;
  const arr = doc.page.arrangement;
  const regions = regionsFor(arr);
  const onlyRequired = allBlocks(doc.page).every((b) => b.type === "queue-status");
  const found = inspecting ? findBlock(doc, inspecting) : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>
      <div ref={palette} className="flex flex-col gap-3">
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
            if (b) onChange(addBlock(doc, addTo, b), D);
          }}
          className="flex flex-col gap-1"
        >
          {BLOCK_TYPES.filter((b) => !b.locked).map((b) => (
            <ListBoxItem
              key={b.type}
              id={b.type}
              textValue={blockLabel(b.type)}
              className="cursor-grab rounded-lg border border-border bg-surface px-3 py-1.5 text-sm outline-none hover:bg-default data-[dragging]:opacity-40 data-[focus-visible]:ring-2 data-[focus-visible]:ring-accent"
            >
              {blockLabel(b.type)}
            </ListBoxItem>
          ))}
        </ListBox>
        <p className="text-xs text-muted">{L.paletteHelp}</p>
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
            onChange(
              {
                ...doc,
                page: { ...(doc.page as NonNullable<LayoutDoc["page"]>), arrangement },
              },
              D,
            )
          }
          className="max-w-xs"
        />
        <p className="text-xs text-muted">{L.dragHelp}</p>
        {onlyRequired ? (
          <div className="flex flex-col items-start gap-2 rounded-xl border border-border bg-default/40 p-4">
            <h4 className="text-sm font-semibold">{L.blocksEmptyTitle}</h4>
            <p className="text-sm text-muted">{L.blocksEmptyBody}</p>
            <div className="flex flex-wrap gap-2">
              {(["heading", "text", "notice"] as const).map((ty) => (
                <Button
                  key={ty}
                  size="sm"
                  variant="outline"
                  onPress={() => {
                    const b = makeBlock(doc, ty);
                    if (b) onChange(addBlock(doc, "main", b), D);
                  }}
                >
                  <IconPlus />
                  {blockLabel(ty)}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
        {regions.map((r) => (
          <RegionList
            key={r}
            region={r}
            doc={doc}
            onChange={onChange}
            onInspect={setInspecting}
            onAnnounce={setAnnouncement}
            onAddHere={(region) => {
              setAddTo(region);
              palette.current?.querySelector<HTMLElement>('[role="row"], [role="option"]')?.focus();
            }}
          />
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
