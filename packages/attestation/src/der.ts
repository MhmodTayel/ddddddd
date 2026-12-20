/** Just enough DER to read one X.509 extension out of a certificate (Node does not expose them). */
export interface DerNode {
  tag: number;
  /** Content bytes. */
  value: Uint8Array;
}

export function readDer(buf: Uint8Array, offset = 0): { node: DerNode; end: number } {
  const tag = buf[offset];
  let p = offset + 1;
  const l0 = buf[p++];
  if (tag === undefined || l0 === undefined) throw new Error("DER: truncated");
  let len = l0;
  if (l0 & 0x80) {
    const n = l0 & 0x7f;
    if (n === 0 || n > 4) throw new Error("DER: unsupported length");
    len = 0;
    for (let i = 0; i < n; i++) {
      const b = buf[p++];
      if (b === undefined) throw new Error("DER: truncated");
      len = len * 256 + b;
    }
  }
  if (p + len > buf.length) throw new Error("DER: length exceeds input");
  return { node: { tag, value: buf.subarray(p, p + len) }, end: p + len };
}

export function readChildren(node: DerNode): DerNode[] {
  const out: DerNode[] = [];
  let p = 0;
  while (p < node.value.length) {
    const { node: c, end } = readDer(node.value, p);
    out.push(c);
    p = end;
  }
  return out;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Apple App Attest nonce extension: 1.2.840.113635.100.8.2 */
export const OID_APPLE_NONCE_HEX = "2a864886f763640802";

/** Returns the raw OCTET STRING payload of extension `oidHex` in a DER certificate, or null. */
export function findExtension(certDer: Uint8Array, oidHex: string): Uint8Array | null {
  const cert = readDer(certDer).node;
  const tbs = readChildren(cert)[0];
  if (!tbs) return null;
  const exts = readChildren(tbs).find((c) => c.tag === 0xa3);
  const list = exts ? readChildren(exts)[0] : undefined;
  if (!list) return null;
  for (const ext of readChildren(list)) {
    const parts = readChildren(ext);
    const oid = parts[0];
    const value = parts[parts.length - 1]; // [oid, critical?, OCTET STRING]
    if (oid?.tag === 0x06 && hex(oid.value) === oidHex && value?.tag === 0x04) return value.value;
  }
  return null;
}

/** Extension value `SEQUENCE { [1] { OCTET STRING nonce } }` → nonce bytes. */
export function parseAppleNonceExtension(ext: Uint8Array): Uint8Array {
  const seq = readDer(ext).node;
  const tagged = readChildren(seq)[0];
  const octets = tagged ? readChildren(tagged)[0] : undefined;
  if (seq.tag !== 0x30 || tagged?.tag !== 0xa1 || octets?.tag !== 0x04) {
    throw new Error("unexpected nonce extension layout");
  }
  return octets.value;
}
