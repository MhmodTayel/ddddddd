import { describe, expect, it } from "vitest";
import { DEFAULT_LAYOUT } from "../layout/defaults.ts";
import { blocksSample } from "../layout/samples/index.ts";
import { parsePreviewMessage, sampleViewModel, UI_STATES } from "./preview.ts";

const ADMIN = "https://admin.flowgate.example";

describe("preview mode", () => {
  it("has a sample view model for every UI state", () => {
    for (const s of UI_STATES) expect(sampleViewModel(s).kind).toBe(s);
  });
  it("accepts a layout from the admin origin", () => {
    const msg = parsePreviewMessage(
      ADMIN,
      { type: "flowgate:layout", layout: blocksSample("https://a.example") },
      ADMIN,
    );
    expect(msg).toMatchObject({ kind: "layout" });
    expect(msg?.kind === "layout" && msg.layout.mode).toBe("blocks");
  });
  it("an invalid layout from the admin origin falls back to the default", () => {
    const msg = parsePreviewMessage(
      ADMIN,
      { type: "flowgate:layout", layout: { schema: 9 } },
      ADMIN,
    );
    expect(msg).toEqual({ kind: "layout", layout: DEFAULT_LAYOUT });
  });
  it("accepts a state pin", () => {
    expect(parsePreviewMessage(ADMIN, { type: "flowgate:state", state: "paused" }, ADMIN)).toEqual({
      kind: "state",
      state: "paused",
    });
  });
  it("ignores other origins and malformed messages", () => {
    const good = { type: "flowgate:state", state: "paused" };
    expect(parsePreviewMessage("https://evil.example", good, ADMIN)).toBeNull();
    expect(
      parsePreviewMessage(ADMIN, { type: "flowgate:state", state: "bogus" }, ADMIN),
    ).toBeNull();
    expect(parsePreviewMessage(ADMIN, { type: "other" }, ADMIN)).toBeNull();
    expect(parsePreviewMessage(ADMIN, "string", ADMIN)).toBeNull();
    expect(parsePreviewMessage(ADMIN, null, ADMIN)).toBeNull();
    expect(parsePreviewMessage(ADMIN, { type: "flowgate:layout" }, ADMIN)).toBeNull();
  });
});
