import { HEADERS } from "@flowgate/protocol";
import type { SecureStorage } from "./types.ts";

const key = (rid: string) => `flowgate.session.${rid}`;

/**
 * Holds the connector's `x-flowgate-session` token per room (the native replacement for the cookie).
 * Call `capture` on EVERY response of the protected API: the connector re-issues the header on
 * sliding sessions. Send `headers(rid)` with every request to that API.
 */
export class SessionStore {
  constructor(private readonly storage: SecureStorage) {}

  async capture(
    rid: string,
    header: (name: string) => string | null | undefined,
  ): Promise<boolean> {
    const v = header(HEADERS.session);
    if (!v) return false;
    await this.storage.set(key(rid), v);
    return true;
  }

  get(rid: string): Promise<string | null> {
    return this.storage.get(key(rid));
  }

  async headers(rid: string): Promise<Record<string, string>> {
    const s = await this.get(rid);
    return { [HEADERS.client]: "native", ...(s ? { [HEADERS.session]: s } : {}) };
  }

  clear(rid: string): Promise<void> {
    return this.storage.remove(key(rid));
  }
}
