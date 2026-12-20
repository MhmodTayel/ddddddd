import type { KeyObject, webcrypto } from "node:crypto";
import type { IdentityHandoffClaims, JwsTyp } from "@flowgate/protocol";
import type { SessionCookieFields, SessionCookieResult } from "@flowgate/protocol/node";

/** Public verification key: a Node `KeyObject` or a WebCrypto `CryptoKey` (whichever implementation made it). */
export type VerifyKey = KeyObject | webcrypto.CryptoKey;

type MaybePromise<T> = T | Promise<T>;

/**
 * Every cryptographic primitive the connector decision logic needs. Two implementations with
 * identical behaviour: `nodeCrypto` (node:crypto, default on Node) and `webCrypto` (WebCrypto only,
 * for Cloudflare Workers and other edge runtimes; no `node:*` imports). Methods may be async
 * because WebCrypto is; the Node implementation answers synchronously.
 *
 * `#default-crypto` (package.json `imports`) resolves to the Node implementation by default and to
 * the WebCrypto one under the `workerd` / `worker` / `browser` conditions.
 */
export interface ConnectorCrypto {
  /** Ed25519 public key from a JWK (`x` is base64url). */
  importPublicKey(jwk: { x: string }): MaybePromise<VerifyKey>;
  /** Verify an Ed25519 compact JWS (header, `typ`, signature, `exp`). Throws `JwsError`. */
  verifyJws<T>(
    token: string,
    opts: { typs: JwsTyp[]; keys: Map<string, VerifyKey>; nowSec?: number; clockSkewSec?: number },
  ): MaybePromise<T>;
  /** `v1.…` session cookie (HMAC-SHA256 with the integration key). */
  formatSessionCookie(
    f: SessionCookieFields,
    kid: string,
    integrationKey: Uint8Array | string,
  ): MaybePromise<string>;
  parseSessionCookie(
    value: string,
    keys: Map<string, Uint8Array | string>,
    nowSec: number,
  ): MaybePromise<SessionCookieResult>;
  /** `b64u(HMAC-SHA256(pepper, userId))[0..16]`. */
  hashIdentity(pepper: Uint8Array | string, userId: string): MaybePromise<string>;
  /** Same over the /24 (IPv4) or /64 (IPv6) prefix. Throws on an invalid IP. */
  hashIpPrefix(pepper: Uint8Array | string, ip: string): MaybePromise<string>;
  /** Wave 7 web login hand-off token (`signIdentityHandoff` in protocol/node); secret is base64url. */
  signIdentityHandoff(opts: {
    iid: string;
    kid: string;
    secret: string;
    claims: IdentityHandoffClaims;
  }): MaybePromise<string>;
  /** Front API request authentication headers (see `canonicalRequest` in protocol/node). */
  signConnectorRequest(
    req: { method: string; pathWithQuery: string; body: string },
    auth: { iid: string; kid: string; secret: string },
    nowSec?: number,
  ): MaybePromise<Record<string, string>>;
}
