import { queueUrl } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import { parseRoute } from "./route.ts";

const opts = { mock: false, origin: "https://q.example" };

describe("parseRoute", () => {
  it("reads rid and target from a contract queueUrl", () => {
    const url = new URL(
      queueUrl("https://q.example", "egy-mar 1", "https://tazkarti.com/buy?x=1", {
        layoutId: "lay1",
        locale: "ar",
      }),
    );
    const r = parseRoute(url.pathname, url.searchParams, opts);
    expect(r).toEqual({ rid: "egy-mar 1", target: "https://tazkarti.com/buy?x=1" });
    expect(url.searchParams.get("lang")).toBe("ar");
  });
  it("accepts a trailing slash and ignores `l`", () => {
    const p = new URLSearchParams("l=evil&target=https://a.example");
    expect(parseRoute("/r/room-1/", p, opts)).toEqual({
      rid: "room-1",
      target: "https://a.example",
    });
  });
  it("falls back to ?rid= / the mock room and the page origin", () => {
    expect(parseRoute("/", new URLSearchParams("rid=abc"), opts).rid).toBe("abc");
    expect(parseRoute("/", new URLSearchParams(), { ...opts, mock: true })).toEqual({
      rid: "mock-room",
      target: "https://q.example",
    });
    expect(parseRoute("/", new URLSearchParams(), opts).rid).toBe("");
  });
  it("survives a malformed percent-encoding", () => {
    expect(parseRoute("/r/%E0%A4%A", new URLSearchParams("rid=x"), opts).rid).toBe("x");
  });
});
