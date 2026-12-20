import { describe, expect, it } from "vitest";
import { CborError, decodeCbor, encodeCbor } from "../src/cbor.ts";

describe("cbor", () => {
  it("round-trips the supported subset", () => {
    const v = new Map<unknown, unknown>([
      ["a", [1, -1, 300, 70000, true, false, null]],
      ["b", Uint8Array.from([1, 2, 3])],
      [-1, "héllo"],
    ]);
    const out = decodeCbor(encodeCbor(v as never)) as Map<unknown, unknown>;
    expect(out.get("a")).toEqual([1, -1, 300, 70000, true, false, null]);
    expect(out.get("b")).toEqual(Uint8Array.from([1, 2, 3]));
    expect(out.get(-1)).toBe("héllo");
  });

  it("decodes a known vector (RFC 8949 appendix A)", () => {
    // {"a": 1, "b": [2, 3]}
    const b = Buffer.from("a26161016162820203", "hex");
    const m = decodeCbor(b) as Map<unknown, unknown>;
    expect(m.get("a")).toBe(1);
    expect(m.get("b")).toEqual([2, 3]);
  });

  it.each([
    ["truncated", "a16161"],
    ["trailing", "0100"],
    ["indefinite array", "9f01ff"],
    ["tag", "c074323031332d30332d32315432303a30343a30305a"],
    ["float", "f93c00"],
    ["length beyond input", "5a00ffffff00"],
  ])("rejects %s", (_n, hex) => {
    expect(() => decodeCbor(Buffer.from(hex, "hex"))).toThrow(CborError);
  });

  it("bounds nesting depth", () => {
    expect(() => decodeCbor(Buffer.from("81".repeat(20) + "00", "hex"))).toThrow(CborError);
  });
});
