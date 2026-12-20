import { getPreset, withAssetOrigin } from "@flowgate/layout-presets";
import type { LayoutDoc } from "@flowgate/protocol";

/**
 * Mock mode only (`?mock=1&preset=<id>`): a ready-made theme with its assets served from this
 * origin (`/presets/*`, see `presetAssets` in vite.config.ts). Lazy-loaded, never on the first screen.
 */
export function presetLayout(id: string, origin: string): LayoutDoc | null {
  const preset = getPreset(id);
  return preset ? withAssetOrigin(preset.doc, `${origin}/presets`) : null;
}
