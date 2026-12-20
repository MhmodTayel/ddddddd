import type { LayoutDoc, LayoutMode } from "@flowgate/protocol";

export interface LayoutPreset {
  id: string;
  name: { en: string; ar: string };
  description: { en: string; ar: string };
  tags: string[];
  mode: LayoutMode;
  doc: LayoutDoc;
  /** Thumbnail (EN, mobile) URL under `PRESET_ASSET_BASE`. */
  thumbnail: string;
}
