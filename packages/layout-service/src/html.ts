import sanitizeHtml from "sanitize-html";
import { isSlotName } from "./constants.ts";
import type { LayoutPolicy } from "./types.ts";
import { hasControlChars, isAllowedLink, isAssetUrl, stripControlChars } from "./urls.ts";

const ALLOWED_TAGS = [
  "div",
  "span",
  "p",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "small",
  "sub",
  "sup",
  "mark",
  "abbr",
  "time",
  "blockquote",
  "pre",
  "code",
  "section",
  "article",
  "aside",
  "header",
  "footer",
  "main",
  "nav",
  "figure",
  "figcaption",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "a",
  "img",
  "flowgate-slot",
];
const ALLOWED = new Set(ALLOWED_TAGS);

/** Tags whose text content is dropped along with the tag (never shown as visible text). */
const NON_TEXT_TAGS = [
  "script",
  "style",
  "textarea",
  "option",
  "noscript",
  "template",
  "title",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "svg",
  "math",
  "select",
  "applet",
];

const CLASS_TOKEN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ID_VALUE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Ids that would shadow `document`/`window` properties (DOM clobbering). */
const CLOBBER_IDS = new Set([
  "cookie",
  "location",
  "document",
  "window",
  "body",
  "head",
  "forms",
  "images",
  "links",
  "scripts",
  "domain",
  "referrer",
  "title",
  "defaultview",
  "attributes",
  "children",
  "parentnode",
  "nodetype",
  "namespaceuri",
  "ownerdocument",
  "documentelement",
  "constructor",
  "prototype",
  "__proto__",
]);
const LANG_VALUE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const ARIA_NAME = /^aria-[a-z]+$/;
const ARIA_VALUE = /^[^<>]{0,200}$/;

function brief(v: string): string {
  const flat = stripControlChars(v);
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat;
}

function cleanAttribute(
  tag: string,
  name: string,
  value: string,
  policy: LayoutPolicy,
): string | null {
  switch (name) {
    case "class": {
      const tokens = value.split(/\s+/).filter(Boolean);
      return tokens.length > 0 && tokens.every((t) => CLASS_TOKEN.test(t))
        ? tokens.join(" ")
        : null;
    }
    case "id":
      return ID_VALUE.test(value) && !CLOBBER_IDS.has(value.toLowerCase()) ? value : null;
    case "lang":
      return LANG_VALUE.test(value) ? value : null;
    case "dir":
      return value === "ltr" || value === "rtl" || value === "auto" ? value : null;
    case "alt":
      return tag === "img" && value.length <= 300 ? value : null;
    case "href":
      return tag === "a" && isAllowedLink(value.trim(), policy) ? value.trim() : null;
    case "src":
      return tag === "img" && isAssetUrl(value.trim(), policy) ? value.trim() : null;
    case "name":
      return tag === "flowgate-slot" && isSlotName(value) ? value : null;
    default:
      return ARIA_NAME.test(name) && ARIA_VALUE.test(value) && !hasControlChars(value)
        ? value
        : null;
  }
}

/** Self-closing custom elements are not recognised by HTML parsers; make them explicit. */
function normalizeSlots(html: string): string {
  return html.replace(/<flowgate-slot\b([^>]*?)\s*\/>/gi, "<flowgate-slot$1></flowgate-slot>");
}

/** Allowlist HTML sanitizer for html-mode templates. Never throws on bad input. */
export function sanitizeTemplateHtml(
  html: string,
  policy: LayoutPolicy,
): { html: string; removed: string[]; slots: string[] } {
  if (typeof html !== "string") return { html: "", removed: ["non-string HTML"], slots: [] };
  const removed = new Set<string>();
  const slots: string[] = [];
  try {
    const out = sanitizeHtml(normalizeSlots(html), {
      allowedTags: ALLOWED_TAGS,
      allowedAttributes: {
        "*": ["class", "id", "lang", "dir", "aria-*"],
        a: ["href", "rel"],
        img: ["src", "alt"],
        "flowgate-slot": ["name"],
      },
      allowedSchemes: ["https", "http"], // real filtering is cleanAttribute()
      allowProtocolRelative: false,
      nonTextTags: NON_TEXT_TAGS,
      disallowedTagsMode: "discard",
      transformTags: {
        "*": (tagName, attribs) => {
          if (!ALLOWED.has(tagName)) {
            removed.add(`<${tagName}>`);
            return { tagName, attribs: {} };
          }
          const kept: Record<string, string> = {};
          for (const [name, raw] of Object.entries(attribs)) {
            const v = cleanAttribute(tagName, name, raw, policy);
            if (v !== null) kept[name] = v;
            else removed.add(`${name}="${brief(raw)}" on <${tagName}>`);
          }
          if (tagName === "a" && kept.href) kept.rel = "noopener noreferrer";
          if (tagName === "flowgate-slot" && kept.name) slots.push(kept.name);
          return { tagName, attribs: kept };
        },
      },
      exclusiveFilter: (frame) => {
        if (frame.tag === "img" && !frame.attribs.src) return true;
        if (frame.tag === "flowgate-slot" && !frame.attribs.name) return true;
        return false;
      },
    });
    return { html: out, removed: [...removed], slots: [...new Set(slots)] };
  } catch {
    return { html: "", removed: ["unparseable HTML"], slots: [] };
  }
}
