import { type IntegrationConfigSnapshot, JWS_TYP } from "@flowgate/protocol";
import { defaultCrypto } from "#default-crypto";
import type { ConnectorCrypto, VerifyKey } from "./crypto.ts";
import { type CompiledRules, compileRules } from "./matcher.ts";

export type RefreshResult =
  | { status: "updated"; version: number }
  | { status: "not_modified" }
  | { status: "error"; error: string };

export interface ConfigProviderOptions {
  iid: string;
  configUrl: string; // full URL of GET /v1/integrations/{iid}/config
  readKey: string;
  /** Snapshot verification keys (the JWKS keys). */
  keys: () => Map<string, VerifyKey>;
  crypto?: ConnectorCrypto;
  /** Unsigned snapshot baked into the build; used until the first successful refresh. */
  bootstrap: IntegrationConfigSnapshot;
  intervalMs?: number; // default 30 s
  timeoutMs?: number;
  fetch?: typeof fetch;
  nowSec?: () => number;
  onError?: (error: string) => void;
  onSkippedRules?: (skipped: CompiledRules["skipped"]) => void;
}

export interface CurrentConfig {
  snapshot: IntegrationConfigSnapshot;
  compiled: CompiledRules;
}

/** Polls the signed integration snapshot; keeps the last known good one; never throws. */
export class ConfigProvider {
  private cur: CurrentConfig;
  private etag: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly o: ConfigProviderOptions) {
    this.cur = this.build(o.bootstrap);
  }

  private build(snapshot: IntegrationConfigSnapshot): CurrentConfig {
    const compiled = compileRules(snapshot.rules);
    if (compiled.skipped.length) this.o.onSkippedRules?.(compiled.skipped);
    return { snapshot, compiled };
  }

  current(): CurrentConfig {
    return this.cur;
  }

  async refresh(): Promise<RefreshResult> {
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${this.o.readKey}` };
      if (this.etag) headers["if-none-match"] = this.etag;
      const res = await (this.o.fetch ?? fetch)(this.o.configUrl, {
        headers,
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000),
      });
      if (res.status === 304) return { status: "not_modified" };
      if (!res.ok) return this.fail(`config http ${res.status}`);
      const jws = (await res.text()).trim();
      const snap = await (this.o.crypto ?? defaultCrypto).verifyJws<IntegrationConfigSnapshot>(
        jws,
        {
          typs: [JWS_TYP.snapshot],
          keys: this.o.keys(),
          nowSec: this.o.nowSec?.() ?? Math.floor(Date.now() / 1000),
        },
      );
      if (snap.v !== 1 || snap.iid !== this.o.iid || typeof snap.rooms !== "object") {
        return this.fail("snapshot shape or iid mismatch");
      }
      if (snap.version < this.cur.snapshot.version) return this.fail("snapshot version regressed");
      this.cur = this.build(snap);
      this.etag = res.headers.get("etag") ?? undefined;
      return { status: "updated", version: snap.version };
    } catch (e) {
      return this.fail(e instanceof Error ? e.message : String(e));
    }
  }

  private fail(error: string): RefreshResult {
    this.o.onError?.(error);
    return { status: "error", error };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), this.o.intervalMs ?? 30_000);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
