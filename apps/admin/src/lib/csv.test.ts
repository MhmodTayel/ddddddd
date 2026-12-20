import type { RoomStatsMinute } from "@flowgate/protocol";
import { describe, expect, it } from "vitest";
import {
  codesToCsv,
  csvCell,
  linksToCsv,
  normalizeCode,
  parseCsv,
  parseKeys,
  REPORT_CSV_COLUMNS,
  reportToCsv,
  toCsv,
} from "./csv.ts";

describe("csv writing", () => {
  it("quotes commas, quotes and newlines", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("l1\nl2")).toBe('"l1\nl2"');
    expect(csvCell("plain")).toBe("plain");
  });
  it("renders null, undefined and non-finite numbers as empty cells", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(Number.NaN)).toBe("");
    expect(csvCell(-5)).toBe("-5");
  });
  it("neutralises spreadsheet formulas in text", () => {
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("-2+3")).toBe("'-2+3");
  });
  it("joins rows with CRLF and a trailing newline", () => {
    expect(
      toCsv([
        ["a", 1],
        ["b", null],
      ]),
    ).toBe("a,1\r\nb,\r\n");
  });
  it("writes codes and links with a header", () => {
    expect(codesToCsv(["AAA", "BBB"])).toBe("code\r\nAAA\r\nBBB\r\n");
    expect(linksToCsv(["https://x/?a=1,2"])).toBe('link\r\n"https://x/?a=1,2"\r\n');
  });
  it("writes the room_stats_minute columns in contract order", () => {
    const m: RoomStatsMinute = {
      roomId: "r1",
      minute: "2027-01-01T10:00:00.000Z",
      enqueued: 10,
      redeemed: 9,
      cancelled: 1,
      completed: 5,
      rejectedPow: 0,
      rejectedCaptcha: 0,
      rejectedRule: 2,
      queueSize: 100,
      theta: 4503599627370496,
      outflowTargetPerMin: 3000,
      outflowEffectivePerMin: 2950,
      redeemThrottled: 4,
      waitP50Sec: null,
      waitP95Sec: 120,
    };
    const [head, row] = reportToCsv([m]).trim().split("\r\n");
    expect(head?.split(",")).toEqual([...REPORT_CSV_COLUMNS]);
    expect(row).toBe(
      "r1,2027-01-01T10:00:00.000Z,10,9,1,5,0,0,2,100,4503599627370496,3000,2950,4,,120",
    );
  });
});

describe("csv parsing", () => {
  it("round-trips quoted cells", () => {
    const rows = [
      ["a", "b,c", 'd"e'],
      ["multi\nline", "", "x"],
    ];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
  it("handles LF, CRLF, a BOM and a missing final newline", () => {
    expect(parseCsv("\uFEFFa,b\r\nc,d\ne,f")).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
    ]);
    expect(parseCsv("")).toEqual([]);
  });
});

describe("parseKeys", () => {
  it("takes one key per line, trimmed, skipping blanks", () => {
    expect(parseKeys("  AAA \n\nBBB\r\n   \nCCC").keys).toEqual(["AAA", "BBB", "CCC"]);
  });
  it("uses the first CSV column and skips a header", () => {
    const r = parseKeys('code,note\nAAA,vip\n"B,B",x\n');
    expect(r.keys).toEqual(["AAA", "B,B"]);
    expect(r.skippedHeader).toBe(true);
    expect(parseKeys("userId\nu1\nu2").keys).toEqual(["u1", "u2"]);
  });
  it("only skips a header on the first line", () => {
    expect(parseKeys("AAA\ncode").keys).toEqual(["AAA", "code"]);
  });
  it("removes exact duplicates and counts them", () => {
    const r = parseKeys("A\nB\nA\nA");
    expect(r.keys).toEqual(["A", "B"]);
    expect(r.duplicates).toBe(2);
  });
  it("is empty for blank input", () => {
    expect(parseKeys(" \n\n").keys).toEqual([]);
  });
});

describe("normalizeCode", () => {
  it("upper-cases and strips spaces and dashes (as the data plane does)", () => {
    expect(normalizeCode(" ab-cd 12 ")).toBe("ABCD12");
  });
});
