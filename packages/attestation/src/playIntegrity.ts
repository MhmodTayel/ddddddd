import { createSign } from "node:crypto";
import { b64uEncode } from "@flowgate/protocol";

const SCOPE = "https://www.googleapis.com/auth/playintegrity";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const API = "https://playintegrity.googleapis.com/v1";

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface PlayIntegrityOptions {
  credentials: ServiceAccount;
  /** The app's Android package name; the token must be for exactly this package. */
  packageName: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Per outbound call; on timeout the visitor is simply "not attested". Default 2000 ms. */
  timeoutMs?: number;
  /** Tokens older than this (or from the future by more than a minute) are rejected. Default 5 min. */
  maxTokenAgeMs?: number;
}

export type PlayIntegrityFailure =
  | "api_error"
  | "bad_package"
  | "bad_nonce"
  | "stale"
  | "app_not_recognized"
  | "device_not_trusted"
  | "malformed";
export type PlayIntegrityResult = { ok: true } | { ok: false; reason: PlayIntegrityFailure };

interface TokenPayloadExternal {
  requestDetails?: { requestPackageName?: string; nonce?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string; packageName?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

/** Parses the service-account JSON given inline or as a file path (env PLAY_INTEGRITY_CREDENTIALS_JSON). */
export function parseServiceAccount(json: string): ServiceAccount {
  const o = JSON.parse(json) as Partial<ServiceAccount>;
  if (typeof o.client_email !== "string" || typeof o.private_key !== "string") {
    throw new Error("service account JSON needs client_email and private_key");
  }
  return { client_email: o.client_email, private_key: o.private_key, token_uri: o.token_uri };
}

export class PlayIntegrityVerifier {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxAgeMs: number;
  private access: { token: string; expiresAtMs: number } | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(private readonly o: PlayIntegrityOptions) {
    this.fetchFn = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 2000;
    this.maxAgeMs = o.maxTokenAgeMs ?? 5 * 60_000;
  }

  /**
   * Accepts only: our package, a Play-recognized binary, MEETS_DEVICE_INTEGRITY, a fresh token, and
   * a nonce equal to one of `acceptableNonces` (the request binding). Never throws.
   */
  async verify(token: string, acceptableNonces: string[]): Promise<PlayIntegrityResult> {
    if (typeof token !== "string" || token.length === 0 || token.length > 32_768) {
      return { ok: false, reason: "malformed" };
    }
    let payload: TokenPayloadExternal | null;
    try {
      payload = await this.decode(token);
    } catch {
      return { ok: false, reason: "api_error" };
    }
    if (!payload) return { ok: false, reason: "api_error" };
    const rd = payload.requestDetails;
    const pkg = this.o.packageName;
    if (rd?.requestPackageName !== pkg || payload.appIntegrity?.packageName !== pkg) {
      return { ok: false, reason: "bad_package" };
    }
    if (!rd.nonce || !acceptableNonces.includes(rd.nonce))
      return { ok: false, reason: "bad_nonce" };
    const ts = Number(rd.timestampMillis);
    const age = this.now() - ts;
    if (!Number.isFinite(ts) || age > this.maxAgeMs || age < -60_000) {
      return { ok: false, reason: "stale" };
    }
    if (payload.appIntegrity?.appRecognitionVerdict !== "PLAY_RECOGNIZED") {
      return { ok: false, reason: "app_not_recognized" };
    }
    if (!payload.deviceIntegrity?.deviceRecognitionVerdict?.includes("MEETS_DEVICE_INTEGRITY")) {
      return { ok: false, reason: "device_not_trusted" };
    }
    return { ok: true };
  }

  private async decode(token: string): Promise<TokenPayloadExternal | null> {
    const access = await this.accessToken();
    const res = await this.fetchFn(
      `${API}/${encodeURIComponent(this.o.packageName)}:decodeIntegrityToken`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
        body: JSON.stringify({ integrity_token: token }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (res.status === 401) this.access = null; // stale cached token: refresh next time
    if (!res.ok) return null;
    const body = (await res.json()) as { tokenPayloadExternal?: TokenPayloadExternal };
    return body.tokenPayloadExternal ?? null;
  }

  private accessToken(): Promise<string> {
    const t = this.access;
    if (t && this.now() < t.expiresAtMs - 60_000) return Promise.resolve(t.token);
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const { client_email, private_key, token_uri } = this.o.credentials;
    const aud = token_uri ?? DEFAULT_TOKEN_URI;
    const iat = Math.floor(this.now() / 1000);
    const enc = (v: unknown) => b64uEncode(new TextEncoder().encode(JSON.stringify(v)));
    const input = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
      iss: client_email,
      scope: SCOPE,
      aud,
      iat,
      exp: iat + 3600,
    })}`;
    const sig = createSign("RSA-SHA256").update(input).sign(private_key);
    const res = await this.fetchFn(aud, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${input}.${b64uEncode(sig)}`,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`token endpoint ${res.status}`);
    const j = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new Error("no access_token");
    this.access = {
      token: j.access_token,
      expiresAtMs: this.now() + (j.expires_in ?? 3600) * 1000,
    };
    return j.access_token;
  }
}
