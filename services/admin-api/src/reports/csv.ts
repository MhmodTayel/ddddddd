/** RFC 4180: fields with comma, quote, CR or LF are quoted, quotes doubled; records end in CRLF. */
export function csvField(v: string | number | null): string {
  if (v === null) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (fields: (string | number | null)[]): string =>
  `${fields.map(csvField).join(",")}\r\n`;
