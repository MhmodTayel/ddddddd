/**
 * Queue page URL (contract `queueUrl`): `/r/{rid}?target=<url>[&l=<layoutId>][&lang=ar|en]`.
 * `lang` is read by `detectLang`; `rid` and `target` are resolved here.
 *
 * TODO(wave3): `l` (layout id) is ignored on purpose: the server decides which layouts a room may
 * use, and the page must not let a visitor pick one before that check exists.
 */
export interface Route {
  rid: string;
  target: string;
}

export function parseRoute(
  pathname: string,
  params: URLSearchParams,
  opts: { mock: boolean; origin: string },
): Route {
  const m = /^\/r\/([^/]+)\/?$/.exec(pathname);
  let rid = "";
  if (m?.[1]) {
    try {
      rid = decodeURIComponent(m[1]);
    } catch {
      rid = "";
    }
  }
  if (!rid) rid = params.get("rid") ?? (opts.mock ? "mock-room" : "");
  return { rid, target: params.get("target") ?? opts.origin };
}
