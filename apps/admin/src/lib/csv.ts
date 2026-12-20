import type { RoomStatsMinute } from "@flowgate/protocol";

/** Max entries per invite call (admin.ts: "Max 50,000 per call"). */
export const MAX_INVITE_BATCH = 50_000;

/**
 * One CSV cell (RFC 4180 quoting). Text starting with a spreadsheet formula character is prefixed
 * with `'` so Excel/Sheets show it as text (CSV injection); numbers are never touched.
 */
export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows to CSV text (CRLF line ends, trailing newline). */
export function toCsv(rows: readonly (readonly (string | number | null | undefined)[])[]): string {
  return `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** Parses CSV text into rows of cells (RFC 4180: quoted cells, doubled quotes, CRLF or LF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const HEADER_WORDS = new Set([
  "code",
  "codes",
  "key",
  "keys",
  "userid",
  "user_id",
  "user id",
  "id",
]);

export interface ParsedKeys {
  keys: string[];
  /** Non-empty input lines that were the same as an earlier one. */
  duplicates: number;
  /** A header line (e.g. `code`) was recognised and skipped. */
  skippedHeader: boolean;
}

/**
 * Keys from pasted text or an uploaded CSV: one per line, the first column of each CSV row.
 * Blank lines are dropped, a leading header word is skipped, and exact duplicates are removed
 * (the API also counts duplicates it already holds). Order is kept.
 */
export function parseKeys(text: string): ParsedKeys {
  const rows = parseCsv(text);
  const keys: string[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  let skippedHeader = false;
  let first = true;
  for (const r of rows) {
    const k = (r[0] ?? "").trim();
    if (!k) continue;
    if (first) {
      first = false;
      if (HEADER_WORDS.has(k.toLowerCase())) {
        skippedHeader = true;
        continue;
      }
    }
    if (seen.has(k)) duplicates++;
    else {
      seen.add(k);
      keys.push(k);
    }
  }
  return { keys, duplicates, skippedHeader };
}

/** Same normalisation as the data plane for `code` invites: upper-case, no spaces or dashes. */
export const normalizeCode = (s: string): string => s.replace(/[\s-]+/g, "").toUpperCase();

/** Generated codes as a one-column CSV with a header. */
export const codesToCsv = (codes: readonly string[]): string =>
  toCsv([["code"], ...codes.map((c) => [c])]);

/** Issued invite links as a one-column CSV with a header. */
export const linksToCsv = (links: readonly string[]): string =>
  toCsv([["link"], ...links.map((l) => [l])]);

export const REPORT_CSV_COLUMNS = [
  "roomId",
  "minute",
  "enqueued",
  "redeemed",
  "cancelled",
  "completed",
  "rejectedPow",
  "rejectedCaptcha",
  "rejectedRule",
  "queueSize",
  "theta",
  "outflowTargetPerMin",
  "outflowEffectivePerMin",
  "redeemThrottled",
  "waitP50Sec",
  "waitP95Sec",
] as const satisfies readonly (keyof RoomStatsMinute)[];

/** `room_stats_minute` rows as CSV (what `GET /rooms/:id/report.csv` returns). */
export const reportToCsv = (minutes: readonly RoomStatsMinute[]): string =>
  toCsv([REPORT_CSV_COLUMNS, ...minutes.map((m) => REPORT_CSV_COLUMNS.map((c) => m[c]))]);

/** Browser download of text content. A no-op outside a browser (tests). */
export function downloadText(filename: string, text: string, mime = "text/csv"): void {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
