import { describe, expect, it } from "vitest";
import { newKeyringEntry, parseKeyring, signTicket, verifyTicket } from "../src/node/index.ts";

describe("parseKeyring", () => {
  it("signs with the active key and verifies active + next + retired", () => {
    const a = newKeyringEntry("a", "active");
    const r = newKeyringEntry("r", "retired");
    const ring = parseKeyring(JSON.stringify([a, r, newKeyringEntry("n", "next")]), "K");
    expect(ring.active.kid).toBe("a");
    expect([...ring.verify.keys()].sort()).toEqual(["a", "n", "r"]);
    expect(ring.publicJwks).toHaveLength(3);
    const old = parseKeyring(JSON.stringify([{ ...r, status: "active" }]), "K");
    const claims = { rid: "x", qid: "q", tgt: "https://t/", iat: 1, exp: 9e9, ph: "pre" as const };
    const tok = signTicket(claims, { kid: "r", privateKey: old.active.privateKey });
    expect(verifyTicket(tok, { keys: ring.verify }).qid).toBe("q");
  });
  it("rejects bad input", () => {
    expect(() => parseKeyring(undefined, "K")).toThrow(/not set/);
    expect(() => parseKeyring("{", "K")).toThrow(/JSON/);
    expect(() => parseKeyring("[]", "K")).toThrow(/non-empty/);
    expect(() => parseKeyring(JSON.stringify([newKeyringEntry("a", "next")]), "K")).toThrow(
      /no active/,
    );
    const two = [newKeyringEntry("a"), newKeyringEntry("b")];
    expect(() => parseKeyring(JSON.stringify(two), "K")).toThrow(/more than one/);
    expect(() => parseKeyring(JSON.stringify([newKeyringEntry("bad kid")]), "K")).toThrow(/kid/);
  });
});
