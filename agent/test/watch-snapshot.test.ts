// SPDX-License-Identifier: AGPL-3.0-only
// The unspent snapshot and the Esplora client, against a scripted explorer serving real blocks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { esplora } from '../src/watch/esplora.ts';
import { mockFetch } from './watch-helpers.ts';
import type { Route } from './watch-helpers.ts';
import { btc, readSnapshot, runSnapshot, summarize, watchedFromSnapshot } from '../src/watch/snapshot.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'watch');
const H9 = '000000008d9dc510f23c2657fc4f67bea30078cc05a90eb89e84cc475c080805';
const H170 = '00000000d1145790a8694403d4063f323d499e655c83426834d4ce2f8dd4a2ee';
const CB9 = '0437cd7f8525ceed2324359c2d0ba26006d92d856a9c20fa0241106ee5a597c9';
const CB170 = 'b1fea52486ce0c62bb442b530a3f0132b826c74e473d1f2c220bfa78111c5082';
const SPEND = 'f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16';

const routes: Record<string, Route> = {
  '/blocks/tip/height': '978041',
  '/block-height/9': H9,
  [`/block/${H9}/raw`]: readFileSync(join(FIX, 'block-9.bin')),
  [`/tx/${CB9}/outspends`]: JSON.stringify([{ spent: true, txid: SPEND, vin: 0, status: { confirmed: true, block_height: 170 } }]),
  '/block-height/170': H170,
  [`/block/${H170}/raw`]: readFileSync(join(FIX, 'block-170.bin')),
  [`/tx/${CB170}/outspends`]: JSON.stringify([{ spent: false }]),
};
const bases = ['https://a.test/api', 'https://b.test/api'];
const noWait = async () => {};

test('snapshot of two real blocks: one spent (block 9 to Hal Finney), one unspent; resume skips done blocks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-snap-'));
  const out = join(dir, 'snap.jsonl');
  const log: string[] = [];
  const api = esplora({ bases, fetch: mockFetch(routes, log), sleep: noWait });
  const r1 = await runSnapshot({ api, heights: [9, 170], out, datasetSha256: 'x', limit: 1, sleep: noWait, now: () => 1e12 });
  assert.deepEqual(r1, { added: 1, done: 1 });
  // A torn write after the first line is dropped and that block fetched again.
  appendFileSync(out, '{"height":170,');
  const r2 = await runSnapshot({ api, heights: [9, 170], out, datasetSha256: 'x', sleep: noWait });
  assert.deepEqual(r2, { added: 1, done: 2 });
  assert.equal(log.filter((u) => u.endsWith('/block-height/9')).length, 1);
  const lines = readSnapshot(readFileSync(out, 'utf8'));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { height: 9, hash: H9, time: 1231473279, txid: CB9, outs: [{ vout: 0, sats: 50e8, p2pk: true, spent: { txid: SPEND, vin: 0, height: 170 } }] });
  const meta = JSON.parse(readFileSync(`${out}.meta.json`, 'utf8'));
  assert.deepEqual(meta, { format: 'bombe/patoshi-snapshot/v1', started_unix: 1e9, tip_height: 978041, dataset_sha256: 'x' });
  await assert.rejects(runSnapshot({ api, heights: [9], out, datasetSha256: 'y', sleep: noWait }), /another dataset/);

  const s = summarize(lines);
  assert.deepEqual([s.blocks, s.coins, s.sats, s.unspentCoins, s.unspentSats, s.notP2pk], [2, 2, 100e8, 1, 50e8, 0]);
  assert.deepEqual(s.spent, [{ height: 9, txid: CB9, vout: 0, sats: 50e8, by: SPEND, at: 170 }]);
  assert.deepEqual([...watchedFromSnapshot(lines, 978041)], [[`${CB170}:0`, { height: 170, sats: 50e8 }]]);
});

test('snapshot refuses replies that do not fit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-snap-'));
  const bad = { ...routes, [`/tx/${CB9}/outspends`]: '[]' };
  const api = esplora({ bases, fetch: mockFetch(bad), sleep: noWait });
  await assert.rejects(runSnapshot({ api, heights: [9], out: join(dir, 's.jsonl'), datasetSha256: 'x', sleep: noWait }), /do not fit/);
  // The explorer names one block and serves another.
  const swapped = { ...routes, [`/block/${H9}/raw`]: routes[`/block/${H170}/raw`] };
  const api2 = esplora({ bases, fetch: mockFetch(swapped), sleep: noWait });
  await assert.rejects(runSnapshot({ api: api2, heights: [9], out: join(dir, 's2.jsonl'), datasetSha256: 'x', sleep: noWait }), /hashes to/);
});

test('esplora: falls back to the second provider, retries a 429 round, gives up on all-404', async () => {
  const log: string[] = [];
  const api = esplora({ bases, fetch: mockFetch({ 'a/blocks/tip/height': 500, '/blocks/tip/height': '7' }, log), sleep: noWait });
  assert.equal(await api.text('/blocks/tip/height'), '7');
  assert.deepEqual(log.map((u) => u.slice(8, 14)), ['a.test', 'b.test']);

  let n = 0;
  const flaky = (async (url: string) => (n++ < 2 ? new Response('slow down', { status: 429 }) : new Response(`ok ${url.slice(8, 9)}`))) as typeof fetch;
  const waits: number[] = [];
  const api2 = esplora({ bases, fetch: flaky, sleep: async (ms) => void waits.push(ms), waitMs: 100 });
  assert.equal(await api2.text('/x'), 'ok a');
  assert.deepEqual(waits, [100]);

  const api3 = esplora({ bases, fetch: mockFetch({}), sleep: noWait });
  await assert.rejects(api3.text('/nope'), /not found/);
  const api4 = esplora({ bases, fetch: mockFetch({ '/h': 'not a hash' }), sleep: noWait });
  await assert.rejects(api4.hash('/h'), /not a block hash/);
  const api5 = esplora({ bases, fetch: mockFetch({ '/big': Buffer.alloc(100) }), maxBytes: 10, sleep: noWait, rounds: 1 });
  await assert.rejects(api5.bytes('/big'), /no provider/);
});

test('btc formatting is exact', () => {
  assert.equal(btc(50e8), '50');
  assert.equal(btc(1_097_650 * 1e8), '1,097,650');
  assert.equal(btc(12_345_678_901), '123.45678901');
  assert.equal(btc(1), '0.00000001');
});

test('a coin spent after the snapshot tip, or only in the mempool, is still watched: the watcher sees that spend', () => {
  const line = (height: number, txid: string, spent: { txid: string; vin: number; height: number | null } | null) => ({
    height, hash: '00'.repeat(32), time: 0, txid, outs: [{ vout: 0, sats: 50e8, p2pk: true, spent }],
  });
  const lines = [
    line(9, CB9, { txid: SPEND, vin: 0, height: 170 }),
    line(10, 'aa'.repeat(32), { txid: 'bb'.repeat(32), vin: 0, height: 978_050 }),
    line(11, 'cc'.repeat(32), { txid: 'dd'.repeat(32), vin: 0, height: null }),
    line(12, 'ee'.repeat(32), null),
  ];
  assert.deepEqual([...watchedFromSnapshot(lines, 978_041).keys()], [`${'aa'.repeat(32)}:0`, `${'cc'.repeat(32)}:0`, `${'ee'.repeat(32)}:0`]);
});

test('esplora: an endless reply is cut off at the size cap, not read to the end', async () => {
  const endless = (async () =>
    new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024)) }))) as typeof fetch;
  const api = esplora({ bases: ['https://a.test/api'], fetch: endless, maxBytes: 64 << 10, rounds: 1, sleep: noWait });
  await assert.rejects(api.bytes('/block/x/raw'), /larger than/);
  const declared = (async () => new Response('x', { headers: { 'content-length': '999999' } })) as typeof fetch;
  await assert.rejects(esplora({ bases: ['https://a.test/api'], fetch: declared, maxBytes: 10, rounds: 1, sleep: noWait }).bytes('/x'), /larger than/);
});
