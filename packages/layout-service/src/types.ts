export interface LayoutPolicy {
  /** Assets must be served from here (https, or http://localhost in dev). */
  assetOrigin: string;
  /** Hosts allowed in links (markdown, link-button, <a href>); https only. */
  allowedLinkHosts: string[];
}
