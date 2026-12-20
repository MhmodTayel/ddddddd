// Production bundler (esbuild). Usage, from a package directory:
//   node ../../scripts/bundle.mjs <entry.ts> [outfile=dist/main.mjs] [--external=pkg,pkg2]
// --lua: copy packages/redis-scripts/lua next to the bundle's parent (`<pkg>/lua`), because
// @flowgate/redis-scripts reads `new URL("../lua/x.lua", import.meta.url)` at runtime.
// --copy=<repo-relative dir>:<name>: copy a directory to `<pkg>/<name>` (e.g. migrations, preset assets).
// Bundles to one self-contained ESM file for node22. Native modules stay external (they must be
// installed in the runtime image: see infra/docker/node-service.Dockerfile, NATIVE_EXTERNALS).
import { cpSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("--"));
const [entry, outfile = "dist/main.mjs"] = positional;
if (!entry) {
  console.error("usage: bundle.mjs <entry.ts> [outfile] [--external=a,b]");
  process.exit(2);
}
const extArg = args.find((a) => a.startsWith("--external="));
// Native / binary-addon packages cannot be bundled.
const external = ["sharp", "cpu-features", "ssh2", ...(extArg ? extArg.slice(11).split(",") : [])];

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external,
  sourcemap: "linked",
  legalComments: "none",
  logLevel: "info",
  // CJS dependencies (pg, pino, ...) call require() / use __dirname: provide them in ESM output.
  banner: {
    js: [
      "import { createRequire as __fgCreateRequire } from 'node:module';",
      "import { fileURLToPath as __fgFileURLToPath } from 'node:url';",
      "import { dirname as __fgDirname } from 'node:path';",
      "const require = __fgCreateRequire(import.meta.url);",
      "const __filename = __fgFileURLToPath(import.meta.url);",
      "const __dirname = __fgDirname(__filename);",
    ].join("\n"),
  },
});

if (args.includes("--lua")) {
  const src = join(dirname(fileURLToPath(import.meta.url)), "../packages/redis-scripts/lua");
  const dest = join(dirname(resolve(outfile)), "../lua");
  cpSync(src, dest, { recursive: true });
  console.log(`  copied lua scripts -> ${dest}`);
}

for (const arg of args.filter((a) => a.startsWith("--copy="))) {
  const [from, name] = arg.slice(7).split(":");
  if (!from || !name) throw new Error(`bad --copy: ${arg}`);
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", from);
  const dest = join(dirname(resolve(outfile)), "..", name);
  cpSync(src, dest, { recursive: true });
  console.log(`  copied ${from} -> ${dest}`);
}
