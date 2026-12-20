import type { KeyObject } from "node:crypto";
import {
  formatSessionCookie,
  hashIdentity,
  hashIpPrefix,
  parseSessionCookie,
  publicKeyFromJwk,
  signConnectorRequest,
  signIdentityHandoff,
  verifyJws,
} from "@flowgate/protocol/node";
import type { ConnectorCrypto } from "./crypto.ts";

/** `node:crypto` implementation: thin wrappers over `@flowgate/protocol/node`. */
export const nodeCrypto: ConnectorCrypto = {
  importPublicKey: (jwk) => publicKeyFromJwk(jwk),
  verifyJws: (token, opts) =>
    verifyJws(token, { ...opts, keys: opts.keys as Map<string, KeyObject> }),
  formatSessionCookie,
  parseSessionCookie,
  hashIdentity,
  hashIpPrefix,
  signConnectorRequest,
  signIdentityHandoff,
};
