import type { ConnectorSecret } from "@flowgate/protocol/node";
import { signConnectorRequest } from "@flowgate/protocol/node";
import type { ConsumeResult, FrontApiPort } from "./types.ts";

export interface FetchFrontApiOptions {
  baseUrl: string;
  iid: string;
  /** Called per request so key rotation takes effect without a restart. The `active` key signs. */
  keys: () => readonly ConnectorSecret[];
  timeoutMs?: number; // default 800
  fetch?: typeof fetch;
  nowSec?: () => number;
}

/** `fetch`-based Front API client. Never throws: failures map to "unavailable" / false. */
export class FetchFrontApi implements FrontApiPort {
  private readonly o: FetchFrontApiOptions;
  constructor(o: FetchFrontApiOptions) {
    this.o = o;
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
    return "unavailable";
  }

  async cancel(rid: string, qid: string): Promise<boolean> {
    const status = await this.post(
      `/v1/rooms/${encodeURIComponent(rid)}/tickets/${encodeURIComponent(qid)}/cancel`,
      JSON.stringify({ reason: "completed" }),
    );
    return status === 204 || status === 200;
  }
}
