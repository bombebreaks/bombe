// SPDX-License-Identifier: AGPL-3.0-only
// Bitcoin's raw block format, parsed from bytes an explorer sent. Explorers are untrusted, so the
// parser also proves the bytes are the block they claim to be: the header hashes to the hash that
// was asked for, that hash meets the header's own target, and the transactions hash up to the
// header's merkle root. A forged block would need real proof of work.

import { createHash } from 'node:crypto';

export const sha256d = (b: Uint8Array): Buffer =>
  createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
/** Bitcoin prints hashes byte-reversed. */
export const rev = (b: Uint8Array): string => Buffer.from(b).reverse().toString('hex');

export interface Outpoint {
  txid: string;
  vout: number;
}
export interface TxOut {
  sats: number;
  script: Buffer;
}
export interface Tx {
  txid: string;
  segwit: boolean;
  inputs: Outpoint[];
  outputs: TxOut[];
}
export interface Header {
  version: number;
  prev: string;
  merkle: string;
  time: number;
  bits: number;
  nonce: number;
  hash: string;
}
export interface Block {
  header: Header;
  txs: Tx[];
}

class Reader {
  at = 0;
  readonly b: Buffer;
  constructor(b: Buffer) {
    this.b = b;
  }
  take(n: number): Buffer {
    if (n < 0 || this.at + n > this.b.length) throw new Error(`block ends early at byte ${this.at}`);
    const s = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return s;
  }
  u8 = () => this.take(1)[0];
  u32 = () => this.take(4).readUInt32LE(0);
  u64(): number {
    const v = this.take(8).readBigUInt64LE(0);
    // 21M BTC is below 2^53 sats; anything larger is not a real output.
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`output value ${v} is out of range`);
    return Number(v);
  }
  varint(): number {
    const f = this.u8();
    if (f < 0xfd) return f;
    if (f === 0xfd) return this.take(2).readUInt16LE(0);
    if (f === 0xfe) return this.u32();
    const v = this.take(8).readBigUInt64LE(0);
    if (v > BigInt(this.b.length)) throw new Error(`count ${v} is larger than the block`);
    return Number(v);
  }
  bytes = () => this.take(this.varint());
}

/** The target a compact `bits` field encodes; a negative or overflowing one is invalid. */
export function bitsTarget(bits: number): bigint {
  const exp = bits >>> 24;
  const mant = BigInt(bits & 0x7fffff);
  if (bits & 0x800000 || mant === 0n || exp > 32) throw new Error(`invalid bits 0x${bits.toString(16)}`);
  return exp <= 3 ? mant >> BigInt(8 * (3 - exp)) : mant << BigInt(8 * (exp - 3));
}

function parseTx(r: Reader): Tx {
  const start = r.at;
  r.take(4); // version
  let segwit = false;
  if (r.b[r.at] === 0) {
    // A legacy transaction never has zero inputs, so 0x00 here is the segwit marker.
    r.take(1);
    if (r.u8() !== 1) throw new Error('unknown segwit flag');
    segwit = true;
  }
  const bodyStart = r.at;
  const inputs: Outpoint[] = [];
  for (let n = r.varint(), i = 0; i < n; i++) {
    const txid = rev(r.take(32));
    const vout = r.u32();
    r.bytes(); // scriptSig
    r.take(4); // sequence
    inputs.push({ txid, vout });
  }
  const outputs: TxOut[] = [];
  for (let n = r.varint(), i = 0; i < n; i++) outputs.push({ sats: r.u64(), script: Buffer.from(r.bytes()) });
  const bodyEnd = r.at;
  if (segwit) for (let i = 0; i < inputs.length; i++) for (let n = r.varint(), j = 0; j < n; j++) r.bytes();
  const lock = r.take(4);
  // The txid hashes the transaction without its witness.
  const base = segwit ? Buffer.concat([r.b.subarray(start, start + 4), r.b.subarray(bodyStart, bodyEnd), lock]) : r.b.subarray(start, r.at);
  return { txid: rev(sha256d(base)), segwit, inputs, outputs };
}

/** Merkle root of txids given in display order; throws on the duplicated-pair mutation (CVE-2012-2459). */
export function merkleRoot(txids: string[]): string {
  let level = txids.map((t) => Buffer.from(t, 'hex').reverse());
  if (!level.length) throw new Error('a block has at least one transaction');
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i];
      const b = level[i + 1] ?? a;
      if (i + 1 < level.length && a.equals(b)) throw new Error('mutated block: a transaction pair repeats');
      next.push(sha256d(Buffer.concat([a, b])));
    }
    level = next;
  }
  return rev(level[0]);
}

/**
 * Parses a raw block and checks it is the block `expectHash` names (when given), with valid
 * proof of work for its own bits and a merkle root that matches its transactions.
 */
export function parseBlock(raw: Uint8Array, expectHash?: string): Block {
  const r = new Reader(Buffer.from(raw));
  const h = r.take(80);
  const hash = rev(sha256d(h));
  const header: Header = {
    version: h.readInt32LE(0),
    prev: rev(h.subarray(4, 36)),
    merkle: rev(h.subarray(36, 68)),
    time: h.readUInt32LE(68),
    bits: h.readUInt32LE(72),
    nonce: h.readUInt32LE(76),
    hash,
  };
  if (expectHash !== undefined && hash !== expectHash) throw new Error(`block hashes to ${hash}, not ${expectHash}`);
  if (BigInt(`0x${hash}`) > bitsTarget(header.bits)) throw new Error(`block ${hash} does not meet its target`);
  const txs: Tx[] = [];
  for (let n = r.varint(), i = 0; i < n; i++) txs.push(parseTx(r));
  if (r.at !== r.b.length) throw new Error(`${r.b.length - r.at} bytes after the last transaction`);
  if (merkleRoot(txs.map((t) => t.txid)) !== header.merkle) throw new Error(`block ${hash}: transactions do not match the merkle root`);
  return { header, txs };
}

/** Pay-to-pubkey: <33 or 65 byte key> OP_CHECKSIG, the script of every 2009-2010 coinbase. */
export const isP2pk = (s: Buffer): boolean =>
  (s.length === 67 && s[0] === 65 && s[66] === 0xac) || (s.length === 35 && s[0] === 33 && s[34] === 0xac);
