import postcss, { type AtRule, type ChildNode, type Declaration, type Rule } from "postcss";
import { PAGE_CSS_FORBIDDEN } from "./constants.ts";
import type { LayoutPolicy } from "./types.ts";
import { isAssetUrl } from "./urls.ts";

const SCOPE = ".fg-custom";
const MAX_DEPTH = 4;

const KEEP_AT_RULES = new Set(["media", "supports", "keyframes", "-webkit-keyframes", "font-face"]);
const PROP = /^(?:--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/;
const BAD_PROPS = /^(?:behavior|-moz-binding|-ms-behavior)$/;
const BAD_FUNCTIONS = /\b(?:image-set|-webkit-image-set|src|image|cross-fade|element|paint)\s*\(/i;
const AT_PARAMS = /^[\w\s():,.%/<>=+*-]*$/;

interface Ctx {
  policy: LayoutPolicy;
  removed: Set<string>;
  keyframes: Map<string, string>;
}

/** Replace quoted strings by spaces so structural regexes ignore their content. */
function stripStrings(v: string): string {
  return v.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
}

/** Split on commas that are outside parentheses, brackets, strings and escapes. */
function splitTopLevel(sel: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (let i = 0; i < sel.length; i++) {
    const c = sel.charAt(i);
    if (c === "\\") {
      cur += c + sel.charAt(i + 1);
      i++;
    } else if (quote) {
      if (c === quote) quote = "";
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === "(" || c === "[") {
      depth++;
      cur += c;
    } else if (c === ")" || c === "]") {
      depth--;
      cur += c;
    } else if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  parts.push(cur);
  return parts;
}

/** Scope one complex selector under `.fg-custom`; `null` if it cannot be scoped safely. */
function scopeSelector(raw: string): string | null {
  const sel = raw.trim().replace(/\s+/g, " ");
  if (sel === "" || /[{};@<]/.test(sel) || sel.includes("\\")) return null;
  // `html.dark` / `:root.dark` / `.dark` → the page toggles `dark` on <html>.
  const dark = /^(?:(?:html|:root)\.dark|\.dark)(?![\w-])(.*)$/i.exec(sel);
  if (dark) return `.dark ${SCOPE}${dark[1] ?? ""}`.trimEnd();
  const root = /^(?:html|body|:root)(?![\w-])(.*)$/i.exec(sel);
  if (root) {
    const rest = root[1] ?? "";
    if (/^\s*[+~]/.test(rest)) return null; // sibling of <body>/<html> is outside the scope
    return `${SCOPE}${rest}`;
  }
  return `${SCOPE} ${sel}`;
}

function scopeSelectorList(selector: string): string | null {
  const out: string[] = [];
  for (const part of splitTopLevel(selector)) {
    const s = scopeSelector(part);
    if (s === null) return null;
    out.push(s);
  }
  return out.join(",");
}

/** Check every `url()` of a value; return the normalised value or `null` when any is unsafe. */
function cleanUrls(value: string, policy: LayoutPolicy): string | null {
  let ok = true;
  const out = value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/gi, (_m, a, b, c) => {
    const url = String(a ?? b ?? c ?? "").trim();
    if (!isAssetUrl(url, policy)) ok = false;
    return `url("${url}")`;
  });
  // Any `url(` left over was malformed (e.g. unbalanced) → reject.
  return ok && !/url\(/i.test(out.replace(/url\("[^"]*"\)/gi, "")) ? out : null;
}

function renameKeyframes(prop: string, value: string, ctx: Ctx): string {
  if (!/^(?:-webkit-)?animation(?:-name)?$/i.test(prop) || ctx.keyframes.size === 0) return value;
  return value.replace(/[A-Za-z_][\w-]*/g, (tok) => ctx.keyframes.get(tok) ?? tok);
}

function declReason(d: Declaration, ctx: Ctx): { value: string } | { reason: string } {
  const prop = d.prop.trim();
  if (!PROP.test(prop)) return { reason: `property "${prop.slice(0, 40)}"` };
  const lower = prop.toLowerCase();
  if (BAD_PROPS.test(lower)) return { reason: lower };
  let value = d.value.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  const bare = stripStrings(value);
  if (bare.includes("\\")) return { reason: `${lower}: escape sequence` };
  if (/expression\s*\(/i.test(bare)) return { reason: `${lower}: expression()` };
  if (/javascript:|vbscript:|data:text|<\/?script|<\/?style/i.test(value)) {
    return { reason: `${lower}: script URL` };
  }
  if (BAD_FUNCTIONS.test(bare)) return { reason: `${lower}: external image function` };
  if (/^(?:position)$/.test(lower) && /^(?:-webkit-)?(?:fixed|sticky)\b/i.test(value)) {
    return { reason: "position: fixed/sticky" };
  }
  if (/url\(/i.test(bare)) {
    const cleaned = cleanUrls(value, ctx.policy);
    if (cleaned === null) return { reason: `${lower}: url() outside the asset origin` };
    value = cleaned;
  }
  value = renameKeyframes(lower, value, ctx);
  const important = d.important ? " !important" : "";
  const full = `${prop}:${value}${important}`;
  if (PAGE_CSS_FORBIDDEN.test(full)) return { reason: `${lower}: forbidden token` };
  return { value: `${prop}:${value}${important}` };
}

function renderDecls(nodes: ChildNode[], ctx: Ctx, inSlotRule: boolean): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.type === "decl") {
      const r = declReason(n, ctx);
      if ("reason" in r) {
        ctx.removed.add(r.reason);
        continue;
      }
      if (inSlotRule && /^(?:display:none|visibility:hidden|opacity:0(?:\.0*)?)\b/i.test(r.value)) {
        ctx.removed.add("rule hiding a <flowgate-slot>");
        continue;
      }
      out.push(r.value);
    } else if (n.type !== "comment") {
      ctx.removed.add("nested rule");
    }
  }
  return out;
}

function renderRule(rule: Rule, ctx: Ctx): string {
  const scoped = scopeSelectorList(rule.selector);
  if (scoped === null) {
    ctx.removed.add(`selector "${rule.selector.trim().slice(0, 40)}"`);
    return "";
  }
  if (PAGE_CSS_FORBIDDEN.test(scoped)) {
    ctx.removed.add("selector with forbidden token");
    return "";
  }
  const decls = renderDecls(rule.nodes ?? [], ctx, /flowgate-slot|queue-status/i.test(scoped));
  return decls.length > 0 ? `${scoped}{${decls.join(";")}}` : "";
}

function keyframeName(rule: AtRule): string | null {
  const name = rule.params.trim().replace(/^["']|["']$/g, "");
  return /^[A-Za-z_][\w-]{0,63}$/.test(name) ? name : null;
}

function renderKeyframes(rule: AtRule, ctx: Ctx): string {
  const name = keyframeName(rule);
  const renamed = name ? ctx.keyframes.get(name) : undefined;
  if (!renamed) {
    ctx.removed.add("@keyframes with an invalid name");
    return "";
  }
  const frames: string[] = [];
  for (const n of rule.nodes ?? []) {
    if (
      n.type !== "rule" ||
      !/^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/i.test(n.selector.trim())
    ) {
      continue;
    }
    const decls = renderDecls(n.nodes ?? [], ctx, false);
    if (decls.length > 0)
      frames.push(`${n.selector.trim().replace(/\s+/g, "")}{${decls.join(";")}}`);
  }
  return `@keyframes ${renamed}{${frames.join("")}}`;
}

function renderFontFace(rule: AtRule, ctx: Ctx): string {
  const decls = rule.nodes ?? [];
  const src = decls.find((n): n is Declaration => n.type === "decl" && /^src$/i.test(n.prop));
  const external =
    !src || /url\(/i.test(src.value) === false || cleanUrls(src.value, ctx.policy) === null;
  if (external) {
    ctx.removed.add("@font-face with an external source");
    return "";
  }
  const out = renderDecls(decls, ctx, false);
  return `@font-face{${out.join(";")}}`;
}

function renderNodes(nodes: ChildNode[], ctx: Ctx, depth: number): string {
  let out = "";
  for (const n of nodes) {
    if (n.type === "rule") {
      out += renderRule(n, ctx);
    } else if (n.type === "atrule") {
      out += renderAtRule(n, ctx, depth);
    } else if (n.type === "decl") {
      ctx.removed.add(`top-level declaration "${n.prop.slice(0, 30)}"`);
    }
  }
  return out;
}

function renderAtRule(rule: AtRule, ctx: Ctx, depth: number): string {
  const name = rule.name.toLowerCase();
  if (!KEEP_AT_RULES.has(name) || depth >= MAX_DEPTH) {
    ctx.removed.add(`@${name}`);
    return "";
  }
  if (name === "font-face") return renderFontFace(rule, ctx);
  if (name === "keyframes" || name === "-webkit-keyframes") return renderKeyframes(rule, ctx);
  const params = rule.params.replace(/\s+/g, " ").trim();
  if (!AT_PARAMS.test(params) || PAGE_CSS_FORBIDDEN.test(params) || /url\(/i.test(params)) {
    ctx.removed.add(`@${name} with unsupported conditions`);
    return "";
  }
  const inner = renderNodes(rule.nodes ?? [], ctx, depth + 1);
  return inner ? `@${name} ${params}{${inner}}` : "";
}

/** Scope CSS under `.fg-custom`, drop @import, external url(), and fixed overlays. */
export function scopeTemplateCss(
  css: string,
  policy: LayoutPolicy,
): { css: string; removed: string[] } {
  const ctx: Ctx = { policy, removed: new Set(), keyframes: new Map() };
  if (typeof css !== "string") return { css: "", removed: ["non-string CSS"] };
  try {
    const root = postcss.parse(css);
    root.walkAtRules(/^(?:-webkit-)?keyframes$/i, (r) => {
      const n = keyframeName(r);
      if (n) ctx.keyframes.set(n, `fg-custom-${n}`);
    });
    const out = renderNodes(root.nodes, ctx, 0);
    return { css: out, removed: [...ctx.removed] };
  } catch {
    return { css: "", removed: ["unparseable CSS"] };
  }
}
