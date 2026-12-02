// SPDX-License-Identifier: AGPL-3.0-only
// Shared by the watch tests: a scripted explorer, and tiny blocks mined at regtest difficulty.

export type Route = Buffer | string | number;
/** A fake fetch: path -> body, or an HTTP status to answer with. */
export function mockFetch(routes: Record<string, Route>, log: string[] = []): typeof fetch {
  return (async (url: string | URL) => {
    const u = String(url);
    log.push(u);
    const base = u.startsWith('https://a.test') ? 'a' : 'b';
    const r = routes[`${base}${new URL(u).pathname.replace(/^\/api/, '')}`] ?? routes[new URL(u).pathname.replace(/^\/api/, '')];
    if (r === undefined) return new Response('not found', { status: 404 });
    if (typeof r === 'number') return new Response('err', { status: r });
    return new Response(r);
  }) as typeof fetch;
}


import { bitsTarget, merkleRoot, rev, sha256d } from '../src/watch/block.ts';

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const varbytes = (b: Buffer) => Buffer.concat([Buffer.from([b.length]), b]);

/** A legacy transaction; no inputs given means a coinbase. `tag` keeps txids apart. */
export function rawTx(inputs: { txid: string; vout: number }[] | null, tag: number): Buffer {
  const ins = inputs ?? [{ txid: '00'.repeat(32), vout: 0xffffffff }];
  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(5_000_000_000n);
  return Buffer.concat([
    u32(1),
    Buffer.from([ins.length]),
    ...ins.map((i) => Buffer.concat([Buffer.from(i.txid, 'hex').reverse(), u32(i.vout), varbytes(u32(tag)), u32(0xffffffff)])),
    Buffer.from([1]),
    value,
    varbytes(Buffer.from([0x51])),
    u32(0),
  ]);
}
export const txidOf = (t: Buffer) => rev(sha256d(t));

export interface Mined {
  height: number;
  hash: string;
  raw: Buffer;
}

/** Mines at regtest difficulty (about two tries a block), so tests get blocks with real proof of work. */
export function mine(height: number, prev: string, txs: Buffer[], bits = 0x207fffff): Mined {
  const merkle = Buffer.from(merkleRoot(txs.map(txidOf)), 'hex').reverse();
  for (let nonce = 0; ; nonce++) {
    const h = Buffer.concat([u32(1), Buffer.from(prev, 'hex').reverse(), merkle, u32(1_700_000_000 + height), u32(bits), u32(nonce)]);
    const hash = rev(sha256d(h));
    if (BigInt(`0x${hash}`) <= bitsTarget(bits)) return { height, hash, raw: Buffer.concat([h, Buffer.from([txs.length]), ...txs]) };
  }
}

/** `n` blocks on top of (height, hash); `extra[height]` adds transactions to that block. */
export function chain(height: number, hash: string, n: number, tag: number, extra: Record<number, Buffer[]> = {}): Mined[] {
  const out: Mined[] = [];
  for (let i = 1; i <= n; i++) {
    const h = height + i;
    const b = mine(h, out.length ? out[out.length - 1].hash : hash, [rawTx(null, tag * 1000 + h), ...(extra[h] ?? [])]);
    out.push(b);
  }
  return out;
}

/** Puts blocks on the scripted explorer, replacing whatever it served at those heights. */
export function serve(routes: Record<string, Route>, blocks: Mined[], tip?: number): void {
  for (const b of blocks) {
    routes[`/block-height/${b.height}`] = b.hash;
    routes[`/block/${b.hash}/raw`] = b.raw;
  }
  routes['/blocks/tip/height'] = String(tip ?? blocks[blocks.length - 1].height);
}
