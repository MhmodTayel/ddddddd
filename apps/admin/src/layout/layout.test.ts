import { PRESETS } from "@flowgate/layout-presets";
import type { LayoutDoc } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { contrastLevel, toHex } from "../lib/color.ts";
import { unknownPlaceholders } from "./copyKeys.ts";
import {
  addBlock,
  allBlocks,
  hasErrors,
  localIssues,
  moveBlock,
  newBlock,
  nextBlockId,
  removeBlock,
  reorderRegion,
  setCopy,
  setThemeColor,
} from "./draft.ts";
import { layoutMessage, previewUrl, stateMessage, targetOrigin } from "./preview.ts";

const preset = (id: string): LayoutDoc =>
  structuredClone(PRESETS.find((p) => p.id === id)?.doc as LayoutDoc);

describe("preview messages", () => {
  it("builds the contract messages and forces the scheme without mutating the draft", () => {
    const d = preset("classic");
    const m = layoutMessage(d, { scheme: "dark" });
    expect(m.type).toBe("flowgate:layout");
    expect(m.layout.theme.colorScheme).toBe("dark");
    expect(layoutMessage(d, { scheme: "auto" }).layout).toBe(d);
    expect(d.theme.colorScheme).toBe("system");
    expect(stateMessage("your_turn")).toEqual({ type: "flowgate:state", state: "your_turn" });
  });
  it("builds the iframe URL and target origin", () => {
    const u = previewUrl("http://localhost:5173", { state: "waiting", lang: "ar" });
    expect(u).toBe("http://localhost:5173/?preview=1&mock=1&state=waiting&lang=ar");
    expect(targetOrigin(u)).toBe("http://localhost:5173");
  });
});

describe("blocks editing", () => {
  const base = () => preset("info-sidebar");
  it("never removes queue-status", () => {
    const d = base();
    const qs = allBlocks(d.page!).find((b) => b.type === "queue-status")!;
    expect(removeBlock(d, qs.id)).toBe(d);
  });
  it("adds, moves across regions and reorders", () => {
    let d = base();
    const id = nextBlockId(d.page!, "divider");
    d = addBlock(d, "footer", newBlock("divider", id)!);
    expect(d.page!.footer.at(-1)?.id).toBe(id);
    d = moveBlock(d, id, "header", 0);
    expect(d.page!.header[0]?.id).toBe(id);
    expect(d.page!.footer.some((b) => b.id === id)).toBe(false);
    const main = d.page!.main;
    if (main.length >= 2) {
      const last = main.at(-1)!;
      d = reorderRegion(d, "main", [last.id], main[0]!.id, "before");
      expect(d.page!.main[0]?.id).toBe(last.id);
    }
    d = removeBlock(d, id);
    expect(allBlocks(d.page!).some((b) => b.id === id)).toBe(false);
  });
  it("generates unique ids", () => {
    const d = base();
    const a = nextBlockId(d.page!, "spacer");
    d.page!.main.push(newBlock("spacer", a)!);
    expect(nextBlockId(d.page!, "spacer")).not.toBe(a);
  });
});

describe("copy and theme edits", () => {
  it("sets and clears copy per locale", () => {
    let d = preset("classic");
    d = setCopy(d, "page.title", "ar", "عنوان");
    expect(d.copy["page.title"]).toEqual({ ar: "عنوان" });
    d = setCopy(d, "page.title", "ar", "");
    expect(d.copy["page.title"]).toBeUndefined();
  });
  it("creates the dark palette when missing", () => {
    const d = preset("minimal");
    delete d.theme.dark;
    expect(setThemeColor(d, "dark", "accent", "#112233").theme.dark?.accent).toBe("#112233");
  });
  it("finds unknown placeholders", () => {
    expect(unknownPlaceholders("{usersAhead} and {nope} {eta}")).toEqual(["nope"]);
  });
});

describe("localIssues", () => {
  it("accepts every preset", () => {
    for (const p of PRESETS)
      expect(hasErrors(localIssues(structuredClone(p.doc))), p.id).toBe(false);
  });
  it("flags unknown placeholders, missing queue-status and low contrast", () => {
    let d = setCopy(preset("classic"), "waiting.body", "en", "Hi {bogus}");
    expect(localIssues(d).some((i) => i.code === "placeholder")).toBe(true);
    d = setThemeColor(d, "light", "foreground", "#cccccc");
    expect(localIssues(d).some((i) => i.code === "contrast" && i.severity === "error")).toBe(true);
    const b = preset("concert");
    for (const r of ["header", "main", "aside", "footer"] as const) {
      b.page![r] = b.page![r].filter((x) => x.type !== "queue-status");
    }
    expect(localIssues(b).some((i) => i.code === "queue-status")).toBe(true);
  });
  it("flags html without the required slot", () => {
    const d = preset("html-starter");
    d.template!.html.en = "<p>no slot</p>";
    expect(localIssues(d).some((i) => i.code === "slot")).toBe(true);
  });
});

describe("colour helpers", () => {
  it("converts oklch to hex and classifies contrast", () => {
    expect(toHex("oklch(1 0 0)")).toBe("#ffffff");
    expect(toHex("#AABBCC80")).toBe("#aabbcc");
    expect(toHex("red")).toBeNull();
    expect(contrastLevel(2.5)).toBe("block");
    expect(contrastLevel(4)).toBe("warn");
    expect(contrastLevel(7)).toBe("ok");
  });
});
