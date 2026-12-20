import type { ConnectorSecret } from "@flowgate/protocol/node";
import { signConnectorRequest } from "@flowgate/protocol/node";
import type { ConsumeResult, FrontApiOp, FrontApiPort } from "./types.ts";

export interface FetchFrontApiOptions {
  baseUrl: string;
  iid: string;
  /** Called per request so key rotation takes effect without a restart. The `active` key signs. */
  keys: () => readonly ConnectorSecret[];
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

  private async post(path: string, body: string): Promise<number | undefined> {
    const key = this.o.keys().find((k) => k.status === "active");
    if (!key) return undefined;
    const headers = signConnectorRequest(
      { method: "POST", pathWithQuery: path, body },
      { iid: this.o.iid, kid: key.kid, secret: key.secret },
      this.o.nowSec?.(),
    );
    try {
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
