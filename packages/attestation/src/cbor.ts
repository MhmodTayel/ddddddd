/**
 * Minimal CBOR (RFC 8949) decoder: only what Apple App Attest objects use. Definite lengths only;
 * no tags, floats or indefinite items (App Attest never produces them, and rejecting them keeps the
 * parser small and auditable). Maps are returned as `Map` so key order and non-string keys survive.
 */
export type CborValue =
  | number
  | bigint
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<CborValue, CborValue>;

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CborError";
  }
}

const MAX_DEPTH = 8;
const MAX_ITEMS = 4096;

export function decodeCbor(input: Uint8Array): CborValue {
  const r = new Reader(input);
  const v = r.item(0);
  if (r.pos !== input.length) throw new CborError("trailing bytes");
  return v;
}

class Reader {
  pos = 0;
  private items = 0;
  constructor(private readonly b: Uint8Array) {}

  private byte(): number {
    const v = this.b[this.pos++];
    if (v === undefined) throw new CborError("unexpected end");
    return v;
  }

  private take(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.b.length) throw new CborError("length exceeds input");
    const s = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  /** Argument of the initial byte (additional info), as a safe integer. */
  private arg(info: number): number {
    if (info < 24) return info;
    let n: number;
    if (info === 24) n = this.byte();
    else if (info === 25) n = (this.byte() << 8) | this.byte();
    else if (info === 26) n = this.take(4).reduce((a, x) => a * 256 + x, 0);
    else if (info === 27) {
      n = this.take(8).reduce((a, x) => a * 256 + x, 0);
      if (!Number.isSafeInteger(n)) throw new CborError("integer too large");
    } else throw new CborError("indefinite or reserved length");
    return n;
  }

  item(depth: number): CborValue {
    if (depth > MAX_DEPTH) throw new CborError("nesting too deep");
    if (++this.items > MAX_ITEMS) throw new CborError("too many items");
    const first = this.byte();
    const major = first >> 5;
    const info = first & 31;
    switch (major) {
      case 0:
        return this.arg(info);
      case 1:
        return -1 - this.arg(info);
      case 2:
        return this.take(this.arg(info));
      case 3:
        return new TextDecoder("utf-8", { fatal: true }).decode(this.take(this.arg(info)));
      case 4: {
        const n = this.arg(info);
        if (n > MAX_ITEMS) throw new CborError("array too long");
        const out: CborValue[] = [];
        for (let i = 0; i < n; i++) out.push(this.item(depth + 1));
        return out;
      }
      case 5: {
        const n = this.arg(info);
        if (n > MAX_ITEMS) throw new CborError("map too long");
        const out = new Map<CborValue, CborValue>();
        for (let i = 0; i < n; i++) out.set(this.item(depth + 1), this.item(depth + 1));
        return out;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new CborError("unsupported simple value or float");
      default:
        throw new CborError("unsupported major type (tags are not used by App Attest)");
    }
  }
}

/** Test helper: encodes the same subset (definite lengths, canonical shortest integers). */
export function encodeCbor(v: CborValue): Uint8Array {
  const out: number[] = [];
  const head = (major: number, n: number) => {
    const m = major << 5;
    if (n < 24) out.push(m | n);
    else if (n < 256) out.push(m | 24, n);
    else if (n < 65536) out.push(m | 25, n >> 8, n & 255);
    else out.push(m | 26, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  };
  const walk = (x: CborValue): void => {
    if (typeof x === "number") {
      if (x >= 0) head(0, x);
      else head(1, -1 - x);
    } else if (typeof x === "string") {
      const b = new TextEncoder().encode(x);
      head(3, b.length);
      out.push(...b);
    } else if (x instanceof Uint8Array) {
      head(2, x.length);
      for (const c of x) out.push(c);
    } else if (Array.isArray(x)) {
      head(4, x.length);
      for (const e of x) walk(e);
    } else if (x instanceof Map) {
      head(5, x.size);
      for (const [k, e] of x) {
        walk(k);
        walk(e);
      }
    } else if (x === false) out.push(0xf4);
    else if (x === true) out.push(0xf5);
    else if (x === null) out.push(0xf6);
    else throw new CborError("cannot encode value");
  };
  walk(v);
  return Uint8Array.from(out);
}
