import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64uDecode } from "../src/base64url.ts";
import { decryptSecret, encryptSecret } from "../src/node/index.ts";

const kek = new Uint8Array(randomBytes(32));
const plain = new Uint8Array(randomBytes(32));

describe("encryptSecret / decryptSecret", () => {
  it("round-trips and has the documented layout iv[12] || ct[32] || tag[16]", () => {
    const enc = encryptSecret(plain, kek, "room-1");
    expect(b64uDecode(enc).length).toBe(60);
    expect(decryptSecret(enc, kek, "room-1")).toEqual(plain);
  });

  it("uses a fresh iv each time unless one is given", () => {
    expect(encryptSecret(plain, kek, "r")).not.toBe(encryptSecret(plain, kek, "r"));
    const iv = new Uint8Array(12).fill(7);
    expect(encryptSecret(plain, kek, "r", iv)).toBe(encryptSecret(plain, kek, "r", iv));
  });

  it("binds the ciphertext to the room id (AAD) and to the KEK", () => {
    const enc = encryptSecret(plain, kek, "room-1");
    expect(() => decryptSecret(enc, kek, "room-2")).toThrow();
    expect(() => decryptSecret(enc, new Uint8Array(randomBytes(32)), "room-1")).toThrow();
  });

  it("rejects tampering and wrong sizes", () => {
    const enc = encryptSecret(plain, kek, "r");
    const raw = Buffer.from(b64uDecode(enc));
    raw[20] = (raw[20] as number) ^ 1;
    expect(() => decryptSecret(raw.toString("base64url"), kek, "r")).toThrow();
    expect(() => decryptSecret("AAAA", kek, "r")).toThrow();
    expect(() => encryptSecret(new Uint8Array(16), kek, "r")).toThrow();
    expect(() => encryptSecret(plain, new Uint8Array(16), "r")).toThrow();
  });
});
