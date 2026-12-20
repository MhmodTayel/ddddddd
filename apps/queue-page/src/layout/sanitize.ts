import DOMPurify from "dompurify";
import { isSafeHttpsUrl } from "./theme.ts";

/**
 * Defence in depth: the admin API already sanitized the template server-side. We run DOMPurify
 * again with a strict allowlist before touching the DOM. Lives in the lazy "html mode" chunk.
 */
const purify = DOMPurify(window);

purify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    const href = node.getAttribute("href");
    if (href !== null && !isSafeHttpsUrl(href)) node.removeAttribute("href");
    if (node.hasAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer nofollow");
    }
  }
  if (node.tagName === "IMG") {
    const src = node.getAttribute("src");
    if (src === null || !isSafeHttpsUrl(src)) node.remove();
    else node.setAttribute("loading", "lazy");
  }
});

export function sanitizeTemplateHtml(html: string): string {
  return purify.sanitize(html, {
    FORBID_TAGS: [
      "script",
      "style",
      "iframe",
      "frame",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "link",
      "meta",
      "base",
      "svg",
      "math",
      "template",
    ],
    FORBID_ATTR: ["style", "srcset", "formaction", "action"],
    ALLOW_DATA_ATTR: false,
    ADD_TAGS: ["flowgate-slot"],
    ADD_ATTR: ["name"],
    CUSTOM_ELEMENT_HANDLING: {
      tagNameCheck: /^flowgate-slot$/,
      attributeNameCheck: /^name$/,
      allowCustomizedBuiltInElements: false,
    },
    RETURN_TRUSTED_TYPE: false,
  }) as string;
}
