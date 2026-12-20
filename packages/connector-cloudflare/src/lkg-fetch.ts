import type { CacheLike, KVNamespaceLike } from "./env.ts";

/** Last-known-good copy of a successful 200 answer. */
interface Stored {
  body: string;
  etag?: string;
  contentType?: string;
}

const CACHE_TTL_SEC = 7 * 24 * 3600;

/** Synthetic cache key: the Cache API wants a URL; this host never resolves. */
const cacheKey = (name: string): string =>
  `https://flowgate-lkg.invalid/${encodeURIComponent(name)}`;

export interface LkgStores {
  cache?: CacheLike | undefined;
  kv?: KVNamespaceLike | undefined;
}

async function read(stores: LkgStores, name: string): Promise<Stored | undefined> {
  try {
    const hit = await stores.cache?.match(cacheKey(name));
    if (hit) return (await hit.json()) as Stored;
  } catch {
    // fall through to KV
  }
  try {
    const raw = await stores.kv?.get(`flowgate:lkg:${name}`);
    if (raw) return JSON.parse(raw) as Stored;
  } catch {
    // no copy available
  }
  return undefined;
}

async function write(stores: LkgStores, name: string, s: Stored): Promise<void> {
  const json = JSON.stringify(s);
  await Promise.all([
    stores.cache
      ?.put(
        cacheKey(name),
        new Response(json, {
          headers: {
            "content-type": "application/json",
            "cache-control": `max-age=${CACHE_TTL_SEC}`,
          },
        }),
      )
      .catch(() => undefined),
    stores.kv
      ?.put(`flowgate:lkg:${name}`, json, { expirationTtl: CACHE_TTL_SEC })
      .catch(() => undefined),
  ]);
}

/**
 * Wraps `fetch` for the control-plane URLs in `urls` (url → store name): a 200 answer is copied to
 * the Cache API (and KV, when bound); a network error, timeout or 5xx is answered from that copy
 * when one exists. 304, 4xx (bad key, wrong iid: configuration errors) and answers for other URLs
 * pass through unchanged. The copy still has to verify (signature, `exp`, version) in the provider,
 * so a stale or tampered copy cannot widen anything.
 */
export function withLastKnownGood(
  base: typeof fetch,
  urls: Record<string, string>,
  stores: LkgStores,
): typeof fetch {
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const name =
      urls[typeof input === "string" ? input : input instanceof URL ? input.href : input.url];
    if (!name || (!stores.cache && !stores.kv)) return base(input, init);
    const fromCopy = async (): Promise<Response | undefined> => {
      const s = await read(stores, name);
      if (!s) return undefined;
      return new Response(s.body, {
        status: 200,
        headers: {
          "content-type": s.contentType ?? "application/json",
          ...(s.etag ? { etag: s.etag } : {}),
          "x-flowgate-served-from": "last-known-good",
        },
      });
    };
    let res: Response;
    try {
      res = await base(input, init);
    } catch (e) {
      const copy = await fromCopy();
      if (copy) return copy;
      throw e;
    }
    if (res.status >= 500) {
      const copy = await fromCopy();
      if (copy) {
        await res.body?.cancel().catch(() => undefined);
        return copy;
      }
      return res;
    }
    if (res.status === 200) {
      const body = await res.clone().text();
      const etag = res.headers.get("etag");
      const contentType = res.headers.get("content-type");
      await write(stores, name, {
        body,
        ...(etag ? { etag } : {}),
        ...(contentType ? { contentType } : {}),
      });
    }
    return res;
  };
  return wrapped as typeof fetch;
}
