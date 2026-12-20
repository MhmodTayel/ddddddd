import type { TryPassRequest, TryPassResponse } from "@flowgate/protocol";
import type { ConnectorSecret } from "@flowgate/protocol/node";
import { defaultCrypto } from "#default-crypto";
import type { ConnectorCrypto } from "./crypto.ts";
import type { ConsumeResult, FrontApiOp, FrontApiPort, TryPassOutcome } from "./types.ts";

export interface FetchFrontApiOptions {
  baseUrl: string;
  iid: string;
  /** Called per request so key rotation takes effect without a restart. The `active` key signs. */
  keys: () => readonly ConnectorSecret[];
  crypto?: ConnectorCrypto;
  timeoutMs?: number; // default 800
  fetch?: typeof fetch;
  nowSec?: () => number;
  /** Called on 401/403 answers: the integration is misconfigured. Must not throw. */
  onConfigError?: (e: { op: FrontApiOp; status: 401 | 403; rid: string }) => void;
}

/** `fetch`-based Front API client. Never throws: failures map to "unavailable" / false. */
export class FetchFrontApi implements FrontApiPort {
  private readonly o: FetchFrontApiOptions;
  constructor(o: FetchFrontApiOptions) {
    this.o = o;
  }

  private configError(op: FrontApiOp, status: number | undefined, rid: string): void {
    if (status === 401 || status === 403) this.o.onConfigError?.({ op, status, rid });
  }

  private sign(path: string, body: string, key: ConnectorSecret): Promise<Record<string, string>> {
    return Promise.resolve(
      (this.o.crypto ?? defaultCrypto).signConnectorRequest(
        { method: "POST", pathWithQuery: path, body },
        { iid: this.o.iid, kid: key.kid, secret: key.secret },
        this.o.nowSec?.(),
      ),
    );
  }

  private async post(path: string, body: string): Promise<number | undefined> {
    const key = this.o.keys().find((k) => k.status === "active");
    if (!key) return undefined;
    try {
      const headers = await this.sign(path, body, key);

      const res = await (this.o.fetch ?? fetch)(new URL(path, this.o.baseUrl), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 800),
      });
      await res.body?.cancel().catch(() => undefined);
      return res.status;
    } catch {
      return undefined;
    }
  }

  async tryPass(rid: string, req: TryPassRequest, timeoutMs: number): Promise<TryPassOutcome> {
    const key = this.o.keys().find((k) => k.status === "active");
    if (!key) return { kind: "error", reason: "network" };
    const path = `/v1/rooms/${encodeURIComponent(rid)}/try-pass`;
    const body = JSON.stringify(req);
    let res: Response;
    try {
      const headers = await this.sign(path, body, key);
      res = await (this.o.fetch ?? fetch)(new URL(path, this.o.baseUrl), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      return { kind: "error", reason: timedOut ? "timeout" : "network" };
    }
    try {
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        this.configError("try-pass", res.status, rid);
        return { kind: "error", reason: "http", status: res.status };
      }
      return parseTryPass((await res.json()) as TryPassResponse);
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      return { kind: "error", reason: timedOut ? "timeout" : "bad_response" };
    }
  }

  async consume(jti: string, rid: string): Promise<ConsumeResult> {
    const status = await this.post(
      `/v1/admissions/${encodeURIComponent(jti)}/consume`,
      JSON.stringify({ rid }),
    );
    if (status === 204 || status === 200) return "ok";
    if (status === 409) return "already_used";
    this.configError("consume", status, rid);
    if (status === 403) return "forbidden";
    if (status === 401) return "unauthorized";
    return "unavailable";
  }

  async cancel(rid: string, qid: string): Promise<boolean> {
    const status = await this.post(
      `/v1/rooms/${encodeURIComponent(rid)}/tickets/${encodeURIComponent(qid)}/cancel`,
      JSON.stringify({ reason: "completed" }),
    );
    if (status === 204 || status === 200) return true;
    this.configError("cancel", status, rid);
    return false;
  }
}

function parseTryPass(b: Partial<TryPassResponse> | null): TryPassOutcome {
  if (b?.decision === "pass" && typeof b.admissionToken === "string" && b.admissionToken) {
    return { kind: "pass", admissionToken: b.admissionToken };
  }
  if (b?.decision === "queue" && typeof b.queueUrl === "string") {
    return { kind: "queue", queueUrl: b.queueUrl };
  }
  return { kind: "error", reason: "bad_response" };
}
