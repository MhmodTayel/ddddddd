import type { Ed25519Jwk } from "@flowgate/protocol/node";
import { defaultCrypto } from "#default-crypto";
import type { ConnectorCrypto, VerifyKey } from "./crypto.ts";

export interface JwksProviderOptions {
  url: string;
  /** Pinned fallback keys: always trusted, so a JWKS outage never locks everyone out. */
  pinned: Pick<Ed25519Jwk, "kid" | "x">[];
  crypto?: ConnectorCrypto;
  intervalMs?: number; // default 1 h
  fetch?: typeof fetch;
  timeoutMs?: number;
  onError?: (e: unknown) => void;
}

export class JwksProvider {
  private fetched = new Map<string, VerifyKey>();
  private readonly pinned = new Map<string, VerifyKey>();
  private readonly crypto: ConnectorCrypto;
  /** Pending pinned-key imports (async with WebCrypto; none with the Node implementation). */
  private pinnedReady: Promise<unknown> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly o: JwksProviderOptions) {
    this.crypto = o.crypto ?? defaultCrypto;
    const pending: Array<Promise<void>> = [];
    for (const k of o.pinned) {
      const key = this.crypto.importPublicKey(k);
      if (key instanceof Promise) pending.push(key.then((v) => void this.pinned.set(k.kid, v)));
      else this.pinned.set(k.kid, key);
    }
    if (pending.length) this.pinnedReady = Promise.all(pending);
  }

  /** Resolves once the pinned keys are imported (immediately on Node). Never rejects. */
  async ready(): Promise<void> {
    await this.pinnedReady?.catch(() => undefined);
  }

  /** Fetched keys override pinned keys with the same kid. */
  keys(): Map<string, VerifyKey> {
    return new Map([...this.pinned, ...this.fetched]);
  }

  /** Never throws. Returns true when the key set was replaced. */
  async refresh(): Promise<boolean> {
    try {
      await this.ready();
      const res = await (this.o.fetch ?? fetch)(this.o.url, {
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000),
      });
      if (!res.ok) throw new Error(`jwks http ${res.status}`);
      const body = (await res.json()) as { keys?: Array<Partial<Ed25519Jwk>> };
      const next = new Map<string, VerifyKey>();
      for (const k of body.keys ?? []) {
        if (k.kty === "OKP" && k.crv === "Ed25519" && k.kid && k.x) {
          next.set(k.kid, await this.crypto.importPublicKey({ x: k.x }));
        }
      }
      if (next.size === 0) throw new Error("jwks has no usable keys");
      this.fetched = next;
      return true;
    } catch (e) {
      this.o.onError?.(e);
      return false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), this.o.intervalMs ?? 3_600_000);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
