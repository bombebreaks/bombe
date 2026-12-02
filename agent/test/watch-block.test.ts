// SPDX-License-Identifier: AGPL-3.0-only
// The raw block parser against real mainnet blocks, with txids the explorer computed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bitsTarget, isP2pk, merkleRoot, parseBlock } from '../src/watch/block.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'watch');
const raw = (h: number) => readFileSync(join(FIX, `block-${h}.bin`));
const txids = (h: number) => JSON.parse(readFileSync(join(FIX, `block-${h}.txids.json`), 'utf8')) as string[];

const HASH = {
  9: '000000008d9dc510f23c2657fc4f67bea30078cc05a90eb89e84cc475c080805',
  170: '00000000d1145790a8694403d4063f323d499e655c83426834d4ce2f8dd4a2ee',
  522999: '00000000000000000037e4146131e4a0e367108040885faf18b3ea40f285ba9f',
};

test('txids of real blocks match the explorer, legacy and segwit', () => {
  for (const [h, hash] of Object.entries(HASH)) {
    const b = parseBlock(raw(Number(h)), hash);
    assert.deepEqual(b.txs.map((t) => t.txid), txids(Number(h)), `block ${h}`);
  }
  const sw = parseBlock(raw(522999), HASH[522999]);
  assert.equal(sw.txs.length, 34);
  // Twelve transactions there spend with witnesses: their txid must leave the witness out.
  assert.equal(sw.txs.filter((t) => t.segwit).length, 12);
  assert.ok(sw.txs.slice(1).every((t) => t.inputs.length > 0));
});

test('block 170 spends the coinbase of block 9, the first Patoshi coin to move', () => {
  const b9 = parseBlock(raw(9), HASH[9]);
  const cb = b9.txs[0];
  assert.equal(cb.txid, '0437cd7f8525ceed2324359c2d0ba26006d92d856a9c20fa0241106ee5a597c9');
  assert.deepEqual(cb.outputs.map((o) => o.sats), [50e8]);
  assert.ok(isP2pk(cb.outputs[0].script));
  const b170 = parseBlock(raw(170), HASH[170]);
  assert.equal(b170.header.prev, '000000002a22cfee1f2c846adbd12b3e183d4f97683f85dad08a79780a84bd55');
  assert.deepEqual(b170.txs[1].inputs, [{ txid: cb.txid, vout: 0 }]);
  assert.deepEqual(b170.txs[1].outputs.map((o) => o.sats), [10e8, 40e8]);
});

test('bytes that are not the named block are refused', () => {
  assert.throws(() => parseBlock(raw(9), HASH[170]), /hashes to/);
  // A changed transaction byte breaks the merkle root; a changed header byte breaks the hash.
  const tx = Buffer.from(raw(170));
  tx[tx.length - 10] ^= 1;
  assert.throws(() => parseBlock(tx, HASH[170]), /merkle/);
  const hdr = Buffer.from(raw(170));
  hdr[70] ^= 1;
  assert.throws(() => parseBlock(hdr, HASH[170]), /hashes to/);
  assert.throws(() => parseBlock(hdr), /target/);
  assert.throws(() => parseBlock(raw(170).subarray(0, 300)), /ends early/);
  assert.throws(() => parseBlock(Buffer.concat([raw(170), Buffer.from([0])])), /after the last/);
});

test('merkle and bits helpers', () => {
  const [a, b, c] = txids(522999);
  // CVE-2012-2459: [a, b, c, c] has the same root as [a, b, c], and must not pass.
  assert.throws(() => merkleRoot([a, b, c, c]), /mutated/);
  assert.equal(merkleRoot([a]), a);
  assert.equal(bitsTarget(0x1d00ffff), 0xffffn << 208n);
  assert.throws(() => bitsTarget(0x1d80ffff), /invalid/);
});
