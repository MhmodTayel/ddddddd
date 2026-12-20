/** PKCE (RFC 7636) and random-string helpers on WebCrypto. No dependencies, browser and Node 22. */

export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlToString(s: string): string {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** `n` random bytes, base64url-encoded (43 chars for 32 bytes: a valid code_verifier length). */
export function randomString(n = 32, c: Crypto = globalThis.crypto): string {
  return base64url(c.getRandomValues(new Uint8Array(n)));
}

/** `BASE64URL(SHA256(ASCII(verifier)))`: the `S256` code challenge. */
export async function codeChallengeS256(
  verifier: string,
  c: Crypto = globalThis.crypto,
): Promise<string> {
  const digest = await c.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}
