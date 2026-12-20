import type { FlowGateKeyUse } from "@flowgate/protocol";
import type { Ed25519Jwk } from "@flowgate/protocol/node";
import { defaultCrypto } from "#default-crypto";
import type { ConnectorCrypto, VerifyKey } from "./crypto.ts";

export interface JwksProviderOptions {
  url: string;
  /** Pinned fallback keys: always trusted, so a JWKS outage never locks everyone out. */
  pinned: Pick<Ed25519Jwk, "kid" | "x" | "fg_use">[];
  crypto?: ConnectorCrypto;
  intervalMs?: number; // default 1 h
  fetch?: typeof fetch;
  timeoutMs?: number;
  onError?: (e: unknown) => void;
  /**
   * Review H13: called (at most once per refresh and once at start) with the number of keys when
   * no key carries `fg_use` (legacy JWKS / `pinnedJwks`): all keys are then accepted for every use.
   */
  onLegacyKeys?: (keys: number) => void;
}

interface Entry {
  key: VerifyKey;
  use: FlowGateKeyUse | undefined;
}

export class JwksProvider {
  private fetched = new Map<string, Entry>();
  private readonly pinned = new Map<string, Entry>();
  private readonly crypto: ConnectorCrypto;
  /** Pending pinned-key imports (async with WebCrypto; none with the Node implementation). */
  private pinnedReady: Promise<unknown> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly o: JwksProviderOptions) {
    this.crypto = o.crypto ?? defaultCrypto;
    const pending: Array<Promise<void>> = [];
    for (const k of o.pinned) {
      const key = this.crypto.importPublicKey(k);
      if (key instanceof Promise) {
        pending.push(key.then((v) => void this.pinned.set(k.kid, { key: v, use: k.fg_use })));
      } else this.pinned.set(k.kid, { key, use: k.fg_use });
    }
    if (pending.length) this.pinnedReady = Promise.all(pending).then(() => this.noteLegacy());
    this.noteLegacy();
  }

  private merged(): Map<string, Entry> {
    return new Map([...this.pinned, ...this.fetched]);
  }

  /** Legacy = no key at all carries `fg_use`. */
  private isLegacy(m: Map<string, Entry>): boolean {
    for (const e of m.values()) if (e.use) return false;
    return true;
  }

  private noteLegacy(): void {
    const m = this.merged();
    if (m.size > 0 && this.isLegacy(m)) this.o.onLegacyKeys?.(m.size);
  }

  /** Resolves once the pinned keys are imported (immediately on Node). Never rejects. */
  async ready(): Promise<void> {
    await this.pinnedReady?.catch(() => undefined);
  }

  /**
   * Keys that may verify JWS of purpose `use` (Review H13). Fetched keys override pinned keys with
   * the same kid. A key set in which no key carries `fg_use` is legacy: every key is returned.
   */
  keys(use: FlowGateKeyUse = "admission"): Map<string, VerifyKey> {
    const m = this.merged();
    const legacy = this.isLegacy(m);
    return new Map(
      [...m].filter(([, e]) => legacy || e.use === use).map(([kid, e]) => [kid, e.key]),
    );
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
      const next = new Map<string, Entry>();
      for (const k of body.keys ?? []) {
        if (k.kty === "OKP" && k.crv === "Ed25519" && k.kid && k.x) {
          const use = isKeyUse(k.fg_use) ? k.fg_use : undefined;
          next.set(k.kid, { key: await this.crypto.importPublicKey({ x: k.x }), use });
        }
      }
      if (next.size === 0) throw new Error("jwks has no usable keys");
      this.fetched = next;
      this.noteLegacy();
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

const isKeyUse = (v: unknown): v is FlowGateKeyUse =>
  v === "state" || v === "admission" || v === "snapshot";
