import type { AssetRef } from "@flowgate/protocol";
import manifest from "./assets/manifest.json" with { type: "json" };

/**
 * Where preset assets live once published. The admin console copies the files from
 * `assets/` into the room owner's asset library and rewrites these URLs (`withAssetOrigin`).
 * The mock queue page serves them from its own origin instead.
 */
export const PRESET_ASSET_BASE = "https://assets.flowgate.example/presets";

export type PresetAssetId = keyof typeof manifest;

export interface AssetManifestEntry {
  file: string;
  sha256: string;
  width: number;
  height: number;
  bytes: number;
  alt: { en: string; ar: string };
}

export const ASSET_MANIFEST = manifest as Record<PresetAssetId, AssetManifestEntry>;

/** Reference to an original preset asset (content-addressed by `sha256`). */
export function asset(id: PresetAssetId): AssetRef {
  const m = ASSET_MANIFEST[id];
  const ref: AssetRef = {
    id,
    url: `${PRESET_ASSET_BASE}/${m.file}`,
    sha256: m.sha256,
    mime: "image/webp",
    width: m.width,
    height: m.height,
  };
  if (m.alt.en || m.alt.ar) ref.alt = { ...m.alt };
  return ref;
}

/** Deep copy of `value` with every preset asset/thumbnail URL moved under `origin`. */
export function withAssetOrigin<T>(value: T, origin: string): T {
  const json = JSON.stringify(value).split(PRESET_ASSET_BASE).join(origin.replace(/\/$/, ""));
  return JSON.parse(json) as T;
}
