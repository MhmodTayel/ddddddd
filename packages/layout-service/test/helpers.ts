import { PRESETS, withAssetOrigin } from "@flowgate/layout-presets";
import type { LayoutDoc } from "@flowgate/protocol";
import type { LayoutPolicy } from "../src/index.ts";

export const policy: LayoutPolicy = {
  assetOrigin: "https://assets.test.example",
  allowedLinkHosts: ["tazkarti.com", "www.tazkarti.com", "example.com"],
};

export function preset(id: string): LayoutDoc {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) throw new Error(`no preset ${id}`);
  return withAssetOrigin(p.doc, policy.assetOrigin);
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A minimal valid blocks-mode document. */
export function blocksDoc(): LayoutDoc {
  const d = clone(preset("classic"));
  d.mode = "blocks";
  d.page = {
    arrangement: "single",
    header: [],
    main: [
      {
        id: "status",
        type: "queue-status",
        show: { usersAhead: true, eta: true, progress: true, rate: false, lastUpdated: true },
      },
    ],
    aside: [],
    footer: [],
  };
  return d;
}

export function htmlDoc(
  html = '<flowgate-slot name="queue-status"></flowgate-slot>',
  css = "",
): LayoutDoc {
  const d = clone(preset("classic"));
  d.mode = "html";
  d.template = { html: { en: html, ar: html }, css, slots: ["queue-status"] };
  return d;
}
