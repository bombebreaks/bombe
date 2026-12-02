// SPDX-License-Identifier: AGPL-3.0-only
// The watcher: a real Patoshi spend (block 170), catch-up, reorgs, and explorers that lie.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { esplora } from '../src/watch/esplora.ts';
import { poll, readState, watchDay, watchLine } from '../src/watch/watcher.ts';
import type { Watched } from '../src/watch/snapshot.ts';
import { chain, mine, mockFetch, rawTx, serve } from './watch-helpers.ts';
import { bitsTarget } from '../src/watch/block.ts';
import type { Route } from './watch-helpers.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'watch');
const H170 = '00000000d1145790a8694403d4063f323d499e655c83426834d4ce2f8dd4a2ee';
const H169 = '000000002a22cfee1f2c846adbd12b3e183d4f97683f85dad08a79780a84bd55';
const CB9 = '0437cd7f8525ceed2324359c2d0ba26006d92d856a9c20fa0241106ee5a597c9';
const SPEND = 'f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16';
const DAY = 20_000;
const now = () => (DAY * 86400 + 3600) * 1000;
const bases = ['https://a.test/api', 'https://b.test/api'];
/** The test chains are mined at regtest difficulty, so they lift the mainnet floor. */
const REGTEST = bitsTarget(0x207fffff);
const api = (routes: Record<string, Route>, log?: string[]) => esplora({ bases, fetch: mockFetch(routes, log), sleep: async () => {} });

test('a real spend: block 170 moves the coinbase of block 9, and the alarm, status and draft follow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-watch-'));
  const routes: Record<string, Route> = {
    '/blocks/tip/height': '170',
    '/block-height/169': H169,
    '/block-height/170': H170,
    [`/block/${H170}/raw`]: readFileSync(join(FIX, 'block-170.bin')),
  };
  const watched = new Map<string, Watched>([[`${CB9}:0`, { height: 9, sats: 50e8 }]]);
  const r = await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, start: 170, now });
  assert.equal(r.checked, 1);
  assert.equal(r.alarms.length, 1);
  const a = r.alarms[0];
  assert.deepEqual(
    { height: a.height, block: a.block, txid: a.txid, outpoints: a.outpoints, sats: a.sats, btc: a.btc },
    { height: 170, block: H170, txid: SPEND, outpoints: [{ txid: CB9, vout: 0, mined_height: 9, sats: 50e8 }], sats: 50e8, btc: '50' },
  );
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'alarms.jsonl'), 'utf8')), a);
  const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  assert.deepEqual([status.status, status.height, status.hash, status.watched, status.alarms], ['ALARM', 170, H170, 1, 1]);
  const draft = readFileSync(join(dir, `alarm-170-${SPEND}.txt`), 'utf8');
  assert.match(draft, /^Satoshi Watch alarm: coins from a block attributed to Satoshi just moved\./);
  assert.ok(draft.includes('mined in block 9: 50 BTC') && draft.includes(`https://mempool.space/tx/${SPEND}`));

  const w = watchDay(dir, DAY)!;
  assert.deepEqual([w.blocks_checked, w.last_height, w.movement], [1, 170, true]);
  assert.equal(watchLine(w), `Satoshi Watch: 1 block checked, last height 170. ALARM: 50 BTC moved in ${SPEND} (block 170).`);
  // Nothing new: no second alarm, and ALARM stays.
  assert.equal((await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now })).checked, 0);
  assert.equal(readState(dir)!.status, 'ALARM');
  assert.equal(watchDay(undefined, DAY), null);
  assert.equal(watchDay(dir, DAY + 1)!.blocks_checked, 0);
});

const BASE = 'ab'.repeat(32);
const W = { txid: 'cd'.repeat(32), vout: 0 };
const watched = new Map<string, Watched>([[`${W.txid}:${W.vout}`, { height: 12, sats: 50e8 }]]);

test('catch-up from the last block, then a reorg re-checks the orphaned heights', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-watch-'));
  const routes: Record<string, Route> = { '/block-height/100': BASE };
  const a = chain(100, BASE, 5, 1);
  serve(routes, a);
  assert.equal((await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, start: 101, now, maxBlocks: 2 })).height, 102);
  const r = await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now });
  assert.deepEqual([r.checked, r.height, r.alarms.length], [3, 105, 0]);
  assert.equal(watchLine(watchDay(dir, DAY)!), 'Satoshi Watch: 5 blocks checked, last height 105, no movement.');

  // Blocks 104 and 105 are replaced; the new 105 spends a watched coin.
  const spend = rawTx([W], 7);
  const b = chain(103, a[2].hash, 3, 2, { 105: [spend] });
  serve(routes, b);
  const r2 = await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now });
  assert.deepEqual([r2.checked, r2.height, r2.alarms.length], [3, 106, 1]);
  assert.deepEqual([r2.alarms[0].height, r2.alarms[0].block], [105, b[1].hash]);
  const st = readState(dir)!;
  assert.equal(st.reorgs, 1);
  assert.equal(st.recent[st.recent.length - 1].hash, b[2].hash);
  assert.equal(st.days['2024-10-04'].checked, 8);
  // The same spend mined again on yet another branch is the same movement.
  const c = chain(104, b[0].hash, 3, 3, { 105: [spend] });
  serve(routes, c);
  const r3 = await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now });
  assert.deepEqual([r3.height, r3.alarms.length, readState(dir)!.alarm_txids.length], [107, 0, 1]);
});

test('explorers that lie are refused: bits, a fork below the kept window, an inconsistent chain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-watch-'));
  const routes: Record<string, Route> = { '/block-height/100': BASE };
  const a = chain(100, BASE, 2, 1);
  serve(routes, a);
  await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, start: 101, now });
  // Bits that change outside a retarget: an explorer could step them down to mine its own blocks cheaply.
  serve(routes, [mine(103, a[1].hash, [rawTx(null, 9)], 0x2000ffff)]);
  await assert.rejects(poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now }), /bits changed/);
  // A block that does not extend ours, while the explorer still shows ours at that height.
  serve(routes, chain(102, 'ef'.repeat(32), 1, 4));
  await assert.rejects(poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now }), /does not extend/);
  // A whole new chain from below what we keep.
  const other = chain(99, 'ee'.repeat(32), 4, 5);
  serve(routes, other);
  await assert.rejects(poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now }), /owner has to look/);
  assert.equal(readState(dir)!.recent.at(-1)!.height, 102);
  await assert.rejects(poll({ api: api(routes), dir: mkdtempSync(join(tmpdir(), 'bombe-watch-')), watched, now }), /start height/);
  assert.ok(!existsSync(join(dir, 'alarms.jsonl')));
});

test("the day log carries the watch's day; without a watcher it has no watch key", async () => {
  const { runDay } = await import('../src/daily.ts');
  const { parseLedger, utcDay, dayDate } = await import('../src/daylog.ts');
  const { verifyDayLog } = await import('../src/verify.ts');
  const ledger = readFileSync(join(import.meta.dirname, 'fixtures', 'receipts-ledger-p20.jsonl'), 'utf8');
  const first = parseLedger(ledger)[0];
  const day = utcDay(first.started_unix + first.seconds);
  const run = async (watchDir?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'bombe-watchday-'));
    const cfg = {
      puzzle: 20, seed: 'bombe-v1', ledgerFile: join(dir, 'state', 'ledger.jsonl'), holdFile: join(dir, 'state', 'HOLD'),
      experimentDir: join(dir, 'state', 'experiments'), outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337,
      contract: null, siteUrl: 'https://example.test', gpu: null, watchDir,
    };
    const r = await runDay(cfg, { day, now: (day + 1) * 86400 + 3600, puller: async () => ({ ledger, hold: false }), receipt: false });
    return { r, bytes: readFileSync(join(cfg.outDir, `day-${dayDate(day)}.json`)) };
  };
  const plain = await run();
  assert.equal(JSON.parse(plain.bytes.toString()).watch, undefined);

  const wdir = mkdtempSync(join(tmpdir(), 'bombe-watch-'));
  const routes: Record<string, Route> = { '/block-height/100': BASE };
  serve(routes, chain(100, BASE, 3, 1));
  await poll({ api: api(routes), dir: wdir, watched, maxTarget: REGTEST, start: 101, now: () => (day * 86400 + 60) * 1000 });
  const withWatch = await run(wdir);
  const log = JSON.parse(withWatch.bytes.toString());
  assert.deepEqual(log.watch, { blocks_checked: 3, last_height: 103, movement: false, alarms: [] });
  assert.deepEqual(verifyDayLog(withWatch.bytes).errors, []);
  assert.notEqual(withWatch.r.logHash, plain.r.logHash);
});

test('a crash after the alarm was written but before the state: one alarm, status still ALARM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-watch-'));
  const routes: Record<string, Route> = { '/block-height/100': BASE };
  serve(routes, chain(100, BASE, 2, 1, { 102: [rawTx([W], 8)] }));
  await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, start: 101, now, maxBlocks: 1 });
  const before = readFileSync(join(dir, 'state.json'), 'utf8');
  await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now });
  // Put the state back as it was before block 102: the alarm file already has its line.
  writeFileSync(join(dir, 'state.json'), before);
  const r = await poll({ api: api(routes), dir, watched, maxTarget: REGTEST, now });
  assert.deepEqual([r.checked, r.alarms.length], [1, 0]);
  assert.equal(readFileSync(join(dir, 'alarms.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal(readState(dir)!.status, 'ALARM');
  assert.equal(watchDay(dir, DAY)!.movement, true);
});

test('a first block below mainnet difficulty is refused: its bits are not taken on trust', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-watch-'));
  const routes: Record<string, Route> = { '/block-height/100': BASE };
  serve(routes, chain(100, BASE, 1, 1, { 101: [rawTx([W], 9)] }));
  // No maxTarget: the mainnet floor applies, and a cheap block cannot raise an alarm.
  await assert.rejects(poll({ api: api(routes), dir, watched, start: 101, now }), /below the mainnet floor/);
  assert.ok(!existsSync(join(dir, 'alarms.jsonl')));
  assert.equal(readState(dir)!.status, 'OK');
});

test('an alarm needs the exact outpoint: another output of the same coinbase, or an unwatched coin, is no movement', async () => {
  const { findSpends } = await import('../src/watch/watcher.ts');
  const { parseBlock } = await import('../src/watch/block.ts');
  const b170 = parseBlock(readFileSync(join(FIX, 'block-170.bin')), H170);
  const at = (k: string) => findSpends(b170, 170, new Map<string, Watched>([[k, { height: 9, sats: 50e8 }]]), 0);
  assert.equal(at(`${CB9}:1`).length, 0);
  // Block 170's own coinbase is created there, not spent.
  assert.equal(at(`${b170.txs[0].txid}:0`).length, 0);
  assert.equal(at(`${CB9}:0`).length, 1);
});
