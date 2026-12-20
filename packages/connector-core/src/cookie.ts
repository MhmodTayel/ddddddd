export interface CookieAttrs {
  domain?: string | null;
  maxAgeSec: number;
}

/** Secure; HttpOnly; SameSite=Lax; Path=/ (+ Domain). */
export function serializeSetCookie(name: string, value: string, a: CookieAttrs): string {
  const parts = [`${name}=${value}`, "Path=/", `Max-Age=${a.maxAgeSec}`];
  if (a.maxAgeSec <= 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  if (a.domain) parts.push(`Domain=${a.domain}`);
  parts.push("Secure", "HttpOnly", "SameSite=Lax");
  return parts.join("; ");
}

export const clearCookie = (name: string, domain?: string | null): string =>
  serializeSetCookie(name, "", { domain, maxAgeSec: 0 });

/** Parse a `Cookie` request header. First occurrence of a name wins. */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const seg of header.split(";")) {
    const i = seg.indexOf("=");
    if (i < 0) continue;
    const k = seg.slice(0, i).trim();
    if (k && !(k in out)) out[k] = seg.slice(i + 1).trim();
  }
  return out;
}

/** `GET` + `Accept: text/html` + no ajax header. */
export function isNavigationRequest(method: string, headers: Record<string, string>): boolean {
  return (
    method.toUpperCase() === "GET" &&
    (headers.accept ?? "").includes("text/html") &&
    headers["x-flowgate-ajax"] === undefined
  );
}
