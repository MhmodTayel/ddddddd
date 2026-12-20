/**
 * FlowGate helper for Tazkarti single-page apps (≤ 2 KB gzip, no dependencies).
 *
 * The connector answers an AJAX call from a visitor who must queue with `200` and the header
 * `x-flowgate-redirect: <queue page URL>`, provided the request carried `x-flowgate-ajax: <page URL>`
 * (the URL to come back to). This module adds the marker and, on that response, navigates to the
 * queue page. Cross-origin API calls need CORS to allow the request header `x-flowgate-ajax`
 * (the connector already exposes `x-flowgate-redirect`).
 */
const AJAX = "x-flowgate-ajax";
const REDIRECT = "x-flowgate-redirect";

export interface SpaOptions {
  /** Only requests whose absolute URL passes are marked/intercepted. Default: same origin as the page. */
  match?: (url: URL) => boolean;
  /** Queue page origins we may navigate to (exact origins). Default: any https/http origin. */
  allowedQueueOrigins?: string[];
  /** Replace the navigation (e.g. to show a modal first). Receives the queue URL with `target` set. */
  navigate?: (queueUrl: string) => void;
  /** The URL the visitor returns to after the queue. Default: `location.href`. */
  currentUrl?: () => string;
}

/** The queue URL to navigate to, or null if it is not a safe http(s) URL on an allowed origin. */
export function queueTarget(raw: string | null | undefined, o: SpaOptions = {}): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw, location.href);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (o.allowedQueueOrigins && !o.allowedQueueOrigins.includes(u.origin)) return null;
    return u.href;
  } catch {
    return null;
  }
}

const sameOrigin = (u: URL) => u.origin === location.origin;
const go = (url: string, o: SpaOptions) => (o.navigate ? o.navigate(url) : location.assign(url));
const wanted = (url: string, o: SpaOptions) => {
  try {
    return (o.match ?? sameOrigin)(new URL(url, location.href));
  } catch {
    return false;
  }
};

/** Wraps `fetch`: marks matching requests and navigates to the queue when told to. */
export function flowgateFetch(
  base: typeof fetch = (...a) => fetch(...a),
  o: SpaOptions = {},
): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!wanted(url, o)) return base(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(AJAX, o.currentUrl?.() ?? location.href);
    const res = await base(input, { ...init, headers });
    const q = queueTarget(res.headers.get(REDIRECT), o);
    if (!q) return res;
    go(q, o);
    return new Promise<Response>(() => {}); // the page is leaving: never settle (no error toasts)
  };
}

/** Minimal Axios shape so this package needs no Axios types. */
interface AxiosLike {
  interceptors: {
    request: { use(f: (c: AxiosCfg) => AxiosCfg): unknown };
    response: { use(f: (r: AxiosRes) => unknown): unknown };
  };
}
interface AxiosCfg {
  url?: string;
  baseURL?: string;
  headers: { set?(k: string, v: string): unknown } & Record<string, unknown>;
}
interface AxiosRes {
  headers: Record<string, unknown> & { get?(k: string): unknown };
  config?: AxiosCfg;
}

/** Interceptor functions for Axios (`axios.interceptors.request/response.use`). */
export function axiosInterceptors(o: SpaOptions = {}) {
  const abs = (c: AxiosCfg) => new URL(c.url ?? "", c.baseURL ?? location.href).href;
  return {
    request(c: AxiosCfg): AxiosCfg {
      if (wanted(abs(c), o)) {
        const v = o.currentUrl?.() ?? location.href;
        if (c.headers.set) c.headers.set(AJAX, v);
        else c.headers[AJAX] = v;
      }
      return c;
    },
    response(r: AxiosRes): unknown {
      const raw = r.headers.get ? r.headers.get(REDIRECT) : r.headers[REDIRECT];
      const q = queueTarget(typeof raw === "string" ? raw : null, o);
      if (!q) return r;
      go(q, o);
      return new Promise(() => {});
    },
  };
}

/** `installAxios(axios)` registers both interceptors. */
export function installAxios(axios: AxiosLike, o: SpaOptions = {}): void {
  const i = axiosInterceptors(o);
  axios.interceptors.request.use(i.request);
  axios.interceptors.response.use(i.response);
}
