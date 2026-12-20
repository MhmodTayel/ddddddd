// Bundles the Worker into one ESM file (dist/worker.mjs) for `wrangler deploy` / Terraform.
// Conditions `workerd`/`worker` make connector-core's `#default-crypto` resolve to WebCrypto, so
// nothing from `node:*` reaches the bundle (asserted by test/bundle.test.ts).
import { build } from "esbuild";

export async function buildWorker(
  outfile = new URL("../dist/worker.mjs", import.meta.url).pathname,
) {
  return build({
    entryPoints: [new URL("../src/worker.ts", import.meta.url).pathname],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser", "import"],
    minify: false,
    sourcemap: false,
    legalComments: "none",
    logLevel: "warning",
    metafile: true,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = await buildWorker();
  const out = Object.entries(r.metafile.outputs)[0];
  console.log(`built ${out?.[0]} (${out?.[1].bytes} bytes)`);
}
