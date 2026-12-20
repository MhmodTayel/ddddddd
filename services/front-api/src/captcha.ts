export interface CaptchaVerifier {
  verify(token: string, clientIp: string): Promise<boolean>;
}

/** Cloudflare Turnstile siteverify. */
export class TurnstileVerifier implements CaptchaVerifier {
  constructor(
    private readonly secret: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly url = "https://challenges.cloudflare.com/turnstile/v0/siteverify",
  ) {}

  async verify(token: string, clientIp: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret: this.secret, response: token, remoteip: clientIp }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { success?: boolean };
      return body.success === true;
    } catch {
      return false; // fail closed
    }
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
