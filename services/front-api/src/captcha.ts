export interface CaptchaVerifier {
  verify(token: string, clientIp: string): Promise<boolean>;
}

export interface TurnstileOptions {
  /** `closed` (default): a verifier error/timeout rejects. `open`: it lets the visitor through. */
  failPolicy?: "closed" | "open";
  timeoutMs?: number;
  /** Called each time `open` let a visitor through because the verifier was unavailable. */
  onFailOpen?: () => void;
}

/** Cloudflare Turnstile siteverify. */
export class TurnstileVerifier implements CaptchaVerifier {
  constructor(
    private readonly secret: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly url = "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    private readonly opts: TurnstileOptions = {},
  ) {}

  async verify(token: string, clientIp: string): Promise<boolean> {
    try {
      return await this.siteverify(token, clientIp);
    } catch {
      // Verifier unreachable / timed out / malformed reply: the policy decides.
      if (this.opts.failPolicy === "open") {
        this.opts.onFailOpen?.();
        return true;
      }
      return false;
    }
  }

  private async siteverify(token: string, clientIp: string): Promise<boolean> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: this.secret, response: token, remoteip: clientIp }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 3000),
    });
    if (!res.ok) throw new Error(`siteverify HTTP ${res.status}`);
    const body = (await res.json()) as { success?: boolean };
    return body.success === true;
  }
}

/** Test/dev fake: accepts the token "ok". */
export class FakeCaptchaVerifier implements CaptchaVerifier {
  async verify(token: string): Promise<boolean> {
    return token === "ok";
  }
}

/** Production fallback when no Turnstile secret is configured: rejects everything. */
export class DenyCaptchaVerifier implements CaptchaVerifier {
  async verify(): Promise<boolean> {
    return false;
  }
}
