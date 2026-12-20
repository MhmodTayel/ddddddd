import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildVectors } from "./vectors-build.ts";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../vectors");
mkdirSync(dir, { recursive: true });
const v = buildVectors();
const header = { description: v.description, constants: v.constants };
for (const [name, body] of Object.entries(v.files)) {
  writeFileSync(resolve(dir, name), `${JSON.stringify({ ...header, ...body }, null, 2)}\n`);
}
console.log(`wrote ${Object.keys(v.files).length} vector files to ${dir}`);
