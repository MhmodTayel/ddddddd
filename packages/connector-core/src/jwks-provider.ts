import type { KeyObject } from "node:crypto";
import { type Ed25519Jwk, publicKeyFromJwk } from "@flowgate/protocol/node";

export interface JwksProviderOptions {
  url: string;
  /** Pinned fallback keys: always trusted, so a JWKS outage never locks everyone out. */
  pinned: Pick<Ed25519Jwk, "kid" | "x">[];
  intervalMs?: number; // default 1 h
  fetch?: typeof fetch;
  timeoutMs?: number;
  onError?: (e: unknown) => void;
}

export class JwksProvider {
  private fetched = new Map<string, KeyObject>();
  private readonly pinned = new Map<string, KeyObject>();
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly o: JwksProviderOptions) {
    for (const k of o.pinned) this.pinned.set(k.kid, publicKeyFromJwk(k));
  }

  /** Fetched keys override pinned keys with the same kid. */
  keys(): Map<string, KeyObject> {
    return new Map([...this.pinned, ...this.fetched]);
  }

  /** Never throws. Returns true when the key set was replaced. */
  async refresh(): Promise<boolean> {
    try {
      const res = await (this.o.fetch ?? fetch)(this.o.url, {
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000),
      });
      if (!res.ok) throw new Error(`jwks http ${res.status}`);
      const body = (await res.json()) as { keys?: Array<Partial<Ed25519Jwk>> };
      const next = new Map<string, KeyObject>();
      for (const k of body.keys ?? []) {
        if (k.kty === "OKP" && k.crv === "Ed25519" && k.kid && k.x) {
          next.set(k.kid, publicKeyFromJwk({ x: k.x }));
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
