import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildVectors } from "./vectors-build.ts";

const out = fileURLToPath(new URL("../test/vectors/decisions.json", import.meta.url));
writeFileSync(out, `${JSON.stringify(buildVectors(), null, 2)}\n`);
console.log(`wrote ${out}`);
