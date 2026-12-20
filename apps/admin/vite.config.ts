/// <reference types="vitest/config" />
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const PRESET_ASSETS = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../packages/layout-presets/assets",
);

/**
 * Serves `@flowgate/layout-presets` assets at `/presets/*` (mock-mode gallery), the same way
 * `public/samples` is served, and copies them into `dist/presets` on build.
 */
function presetAssets(): Plugin {
  const serve = (
    req: { url?: string },
    res: import("node:http").ServerResponse,
    next: () => void,
  ) => {
    const m = /^\/presets\/((?:thumbnails\/)?[a-z0-9-]+\.webp)(?:\?.*)?$/.exec(req.url ?? "");
    const file = m?.[1] ? join(PRESET_ASSETS, m[1]) : null;
    if (!file || !existsSync(file)) return next();
    res.setHeader("content-type", "image/webp");
    res.end(readFileSync(file));
  };
  return {
    name: "flowgate-preset-assets",
    configureServer: (s) => void s.middlewares.use(serve),
    configurePreviewServer: (s) => void s.middlewares.use(serve),
    generateBundle() {
      for (const dir of ["", "thumbnails"]) {
        const base = join(PRESET_ASSETS, dir);
        if (!existsSync(base)) continue;
        for (const f of readdirSync(base).filter((n) => n.endsWith(".webp"))) {
          this.emitFile({
            type: "asset",
            fileName: `presets/${dir ? `${dir}/` : ""}${f}`,
            source: readFileSync(join(base, f)),
          });
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), presetAssets()],
  build: { target: "es2022", cssCodeSplit: false, sourcemap: false },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
