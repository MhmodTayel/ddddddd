// Reports gzip size of the built JS and CSS. "First screen" = what index.html loads (entry chunk +
// its static imports + CSS); lazy chunks (html mode, real-client crypto) are listed separately.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const dist = new URL("../dist/", import.meta.url).pathname;
const html = readFileSync(join(dist, "index.html"), "utf8");
const first = new Set(
  [...html.matchAll(/(?:src|href)="\/?(assets\/[^"]+)"/g)].map((m) =>
    m[1].replace(/^assets\//, ""),
  ),
);
// static imports of the entry chunk(s)
for (const f of [...first].filter((f) => f.endsWith(".js"))) {
  const src = readFileSync(join(dist, "assets", f), "utf8");
  for (const m of src.matchAll(/from"\.\/([^"]+\.js)"/g)) first.add(m[1]);
}
const gz = (f) => gzipSync(readFileSync(join(dist, "assets", f)), { level: 9 }).length;
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
let js = 0;
let css = 0;
let lazy = 0;
const rows = [];
for (const f of readdirSync(join(dist, "assets")).sort()) {
  if (!/\.(js|css)$/.test(f)) continue;
  const size = gz(f);
  const isFirst = first.has(f);
  if (f.endsWith(".css")) css += size;
  else if (isFirst) js += size;
  else lazy += size;
  rows.push(`${isFirst ? "first " : "lazy  "} ${f.padEnd(44)} ${kb(size)}`);
}
console.log(rows.join("\n"));
const JS_BUDGET = Number.POSITIVE_INFINITY; // the admin console has no hard budget (layout editor is lazy)
const CSS_BUDGET = Number.POSITIVE_INFINITY;
console.log(
  `\nFirst-screen JS : ${kb(js)} gzip (budget ${kb(JS_BUDGET)}) ${js <= JS_BUDGET ? "OK" : "OVER"}`,
);
console.log(
  `CSS             : ${kb(css)} gzip (budget ${kb(CSS_BUDGET)}) ${css <= CSS_BUDGET ? "OK" : "OVER"}`,
);
console.log(`Lazy JS         : ${kb(lazy)} gzip (not on the first screen)`);
if (process.argv.includes("--enforce") && (js > JS_BUDGET || css > CSS_BUDGET)) process.exit(1);
