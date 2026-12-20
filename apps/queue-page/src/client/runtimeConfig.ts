/**
 * Runtime configuration (#67): one image serves every environment. The page reads `/config.json`
 * at boot (written by the nginx container's entrypoint from env, see infra/docker/nginx/
 * 40-flowgate-runtime.sh) and falls back to the `VITE_*` build-time values (dev servers, previews).
 */

export interface RuntimeConfig {
  /** Front API origin (or path prefix); "" = same origin. */
  frontApiUrl: string;
  /** Where layout assets and uploaded images live; defaults to the Front API. */
  assetsBaseUrl: string;
}

const trimSlash = (s: string) => s.replace(/\/+$/, "");
/** "" (same origin), an absolute http(s) URL, or an absolute path. */
const validBase = (s: string) =>
  s === "" || /^https?:\/\/[^\s"'<>]+$/.test(s) || /^\/[^\s"'<>]*$/.test(s);

/** The build-time values (`VITE_FRONT_API_URL`, `VITE_ASSETS_URL`). */
export function envConfig(env: Record<string, unknown> = import.meta.env): RuntimeConfig {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const base = str(env.VITE_FRONT_API_URL) ?? "";
  return { frontApiUrl: base, assetsBaseUrl: str(env.VITE_ASSETS_URL) ?? base };
}

/** Merges a parsed `config.json` over the fallback; invalid or missing fields keep the fallback. */
export function parseRuntimeConfig(raw: unknown, fallback: RuntimeConfig): RuntimeConfig {
  if (typeof raw !== "object" || raw === null) return fallback;
  const r = raw as Record<string, unknown>;
  const pick = (v: unknown, d: string): string =>
    typeof v === "string" && validBase(trimSlash(v)) ? trimSlash(v) : d;
  const frontApiUrl = pick(r.frontApiUrl, fallback.frontApiUrl);
  // Without its own assets URL, assets follow the (possibly overridden) Front API.
  const assetsBaseUrl = pick(
    r.assetsBaseUrl,
    typeof r.frontApiUrl === "string" && r.assetsBaseUrl === undefined
      ? frontApiUrl
      : fallback.assetsBaseUrl,
  );
  return { frontApiUrl, assetsBaseUrl };
}

/** Fetches `/config.json` (no-store, short timeout); any failure yields the fallback. */
export async function loadRuntimeConfig(
  fetchFn: typeof fetch = fetch,
  fallback: RuntimeConfig = envConfig(),
  url = "/config.json",
  timeoutMs = 3000,
): Promise<RuntimeConfig> {
  try {
    const res = await fetchFn(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return fallback;
    return parseRuntimeConfig(await res.json(), fallback);
  } catch {
    // a dev server answers /config.json with index.html (not JSON), an offline fetch throws
    return fallback;
  }
}
