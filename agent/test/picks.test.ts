// SPDX-License-Identifier: AGPL-3.0-only
// Burns that pick the day: the menu, the tally, the indexer against a scripted RPC, and the
// controller day with burns injected.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, encodeEventTopics, toHex } from 'viem';
import { dayDate, parseLedger, utcDay } from '../src/daylog.ts';
import { runDay, postDraft } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { verifyDayLog } from '../src/verify.ts';
import { PICKED, readBurns, withRetry } from '../src/picks/indexer.ts';
import { dayPick, loadMenu, MENU_FILE, openIds, parseMenu, planFor, tally } from '../src/picks/tally.ts';
import type { Burn } from '../src/picks/tally.ts';

const ZERO = `0x${'0'.repeat(64)}` as const;
const A = `0x${'a1'.repeat(20)}` as const;
const B = `0x${'b2'.repeat(20)}` as const;
const C = `0x${'c3'.repeat(20)}` as const;
let n = 0;
const burn = (burner: `0x${string}`, option: number, amount: bigint | string, block: number, ref: `0x${string}` = ZERO): Burn => ({
  burner, option, amount: String(amount), ref, block, log_index: n % 3, tx: `0x${(++n).toString(16).padStart(64, '0')}`,
});

test('menu: the repo file is valid, has the three targets and three experiments, and its ids are what the contract gets', () => {
  const m = loadMenu();
  assert.equal(m.format, 'bombe/pick-menu/v1');
  assert.deepEqual(m.options.map((o) => o.kind), ['target', 'target', 'target', 'experiment', 'experiment', 'experiment']);
  assert.equal(openIds(m), '1,2,3,4,5,6');
  // Fixed wording only: no links, nothing that reads as a placeholder for burner text.
  for (const o of m.options) assert.doesNotMatch(o.task, /https?:|\{|\}|<|>/);
  const text = readFileSync(MENU_FILE, 'utf8');
  const dup = JSON.parse(text);
  dup.options.push({ ...dup.options[0] });
  assert.throws(() => parseMenu(JSON.stringify(dup)), /listed twice/);
  assert.throws(() => parseMenu(JSON.stringify({ ...JSON.parse(text), version: 0 })), /version/);
});

test('tally: most burned wins, ties go to the earlier first burn, ladder burns do not vote', () => {
  assert.equal(tally([]), null);
  // Option 2 has more in total, from two burners.
  let t = tally([burn(A, 1, 50n, 10), burn(B, 2, 30n, 11), burn(C, 2, 30n, 12), burn(B, 2, 5n, 13)]);
  assert.equal(t!.option, 2);
  assert.equal(t!.burned, 65n);
  assert.deepEqual(t!.burners, [{ address: B, amount: 35n }, { address: C, amount: 30n }]);
  // A tie: option 4's first burn is earlier, whatever order the list is in.
  t = tally([burn(A, 3, 10n, 20), burn(B, 4, 7n, 19), burn(C, 4, 3n, 21)].reverse());
  assert.equal(t!.option, 4);
  // Same block: the log index decides.
  t = tally([{ ...burn(A, 5, 1n, 30), log_index: 2 }, { ...burn(B, 6, 1n, 30), log_index: 1 }]);
  assert.equal(t!.option, 6);
  // A burn with a ref (a ladder key, later) never sets the day, however large.
  t = tally([burn(A, 1, 10n ** 30n, 1, `0x${'11'.repeat(32)}`), burn(B, 3, 1n, 2)]);
  assert.equal(t!.option, 3);
  // Amounts past 2^53 stay exact.
  t = tally([burn(A, 1, 2n ** 80n, 1), burn(A, 1, 1n, 2)]);
  assert.equal(t!.burned, 2n ** 80n + 1n);
});

test('dayPick: fixed wording from the menu, and a burn for an unknown id stops the day', () => {
  const m = loadMenu();
  const p = dayPick([burn(A, 5, 9n, 1)], 20000, m)!;
  assert.equal(p.day, 20001);
  assert.equal(p.date, dayDate(20001));
  assert.equal(p.task, m.options.find((o) => o.id === 5)!.task);
  assert.deepEqual(planFor(p), { idea: p.task, pick: '5' });
  assert.equal(dayPick([], 20000, m), null);
  assert.throws(() => dayPick([burn(A, 99, 1n, 1)], 20000, m), /option 99/);
  // a ladder key (a burn with a ref) is no vote: an id the menu never lists does not stop the day
  assert.equal(dayPick([burn(A, 5, 9n, 1), burn(B, 7, 10n ** 30n, 2, `0x${'ab'.repeat(32)}`)], 20000, m)!.option, 5);
});

test('withRetry: waits out 429s, never retries anything else', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  let calls = 0;
  const v = await withRetry(async () => {
    if (++calls < 3) throw Object.assign(new Error('HTTP request failed. Status: 429'), { status: 429 });
    return 'ok';
  }, 7, sleep);
  assert.equal(v, 'ok');
  assert.deepEqual(waits, [1000, 2000]);
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new Error('execution reverted'); }, 7, sleep), /reverted/);
  assert.equal(calls, 1);
  await assert.rejects(withRetry(async () => { throw new Error('Too Many Requests'); }, 3, sleep), /Too Many/);
});

test('indexer: windows of at most the limit, 429s tolerated, wrong logs dropped, duplicates once', async () => {
  const contract = '0x00000000000000000000000000000000000b0b5e' as const;
  const day = 20500;
  const log = (o: { block: number; index: number; burner: `0x${string}`; option: number; amount: bigint; d?: number; address?: string; removed?: boolean }) => ({
    address: o.address ?? contract,
    topics: encodeEventTopics({ abi: [PICKED], eventName: 'Picked', args: { burner: o.burner, option: o.option, day: o.d ?? day } }),
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes32' }], [o.amount, ZERO]),
    blockNumber: toHex(o.block),
    blockHash: `0x${'ab'.repeat(32)}`,
    transactionHash: `0x${o.block.toString(16).padStart(64, '0')}`,
    transactionIndex: '0x0',
    logIndex: toHex(o.index),
    removed: o.removed ?? false,
  });
  const ranges: [number, number][] = [];
  let limited = 0;
  let headTime = (day + 1) * 86400 + 2;
  let headNumber = 25_000_000n;
  let garble = false;
  let cap = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (result: unknown) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      if (method === 'eth_chainId') return reply('0x1237');
      if (method === 'eth_getBlockByNumber') {
        assert.equal(params[0], 'latest');
        return reply({ number: toHex(headNumber), hash: `0x${'cd'.repeat(32)}`, timestamp: toHex(headTime), transactions: [] });
      }
      if (method !== 'eth_getLogs') return res.writeHead(400).end();
      if (limited++ === 0) return res.writeHead(429).end('Too Many Requests');
      const from = Number(params[0].fromBlock);
      const to = Number(params[0].toBlock);
      ranges.push([from, to]);
      const all = [
        log({ block: 12_000_000, index: 1, burner: A, option: 2, amount: 7n }),
        log({ block: 12_000_000, index: 1, burner: A, option: 2, amount: 7n }), // served twice
        log({ block: 11_000_000, index: 0, burner: B, option: 3, amount: 2n ** 70n }),
        log({ block: 11_500_000, index: 0, burner: C, option: 3, amount: 1n, d: day + 1 }), // filter ignored
        log({ block: 11_600_000, index: 0, burner: C, option: 3, amount: 1n, address: '0x00000000000000000000000000000000deadbeef' }),
        log({ block: 11_700_000, index: 0, burner: C, option: 3, amount: 1n, removed: true }),
      ];
      // a broken answer: one Picked log whose data lost its second word
      if (garble) all[2] = { ...all[2], data: all[2].data.slice(0, 66) as `0x${string}` };
      const hits = all.filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to);
      // Robinhood's public RPC refuses a query that matches more than 10,000 logs
      if (cap && hits.length > cap) return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32005, message: `logs matched by query exceeds limit of ${cap}` } }));
      reply(hits);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const burns = await readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 4663, contract, fromBlock: 3_000_000n, day, sleep: async () => {} });
    assert.deepEqual(ranges, [[3_000_000, 12_999_999], [13_000_000, 22_999_999], [23_000_000, 25_000_000]]);
    assert.equal(burns.length, 2);
    assert.deepEqual(burns.map((b) => [b.block, b.option, b.amount]), [[11_000_000, 3, String(2n ** 70n)], [12_000_000, 2, '7']]);
    await assert.rejects(readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 31337, contract, fromBlock: 0n, day }), /chain 4663/);
    // Over the RPC's cap of matching logs: the range is split until each part fits, and nothing is lost. A single
    // block over the cap cannot be split: an error, never a day closed on part of its burns.
    cap = 2;
    ranges.length = 0;
    const split = await readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 4663, contract, fromBlock: 3_000_000n, day, sleep: async () => {} });
    assert.deepEqual(split.map((b) => [b.block, b.option, b.amount]), [[11_000_000, 3, String(2n ** 70n)], [12_000_000, 2, '7']]);
    assert.ok(ranges.length > 3 && ranges.some(([f, t]) => t - f < 10_000_000 - 1));
    cap = 1;
    await assert.rejects(readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 4663, contract, fromBlock: 3_000_000n, day, sleep: async () => {} }), /exceeds limit of 1/);
    cap = 0;
    // A lagging node whose head is still in day D would miss its last burns: refused, no logs read.
    headTime = (day + 1) * 86400 - 1;
    ranges.length = 0;
    await assert.rejects(readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 4663, contract, fromBlock: 3_000_000n, day }), /has not reached the end of day/);
    assert.deepEqual(ranges, []);
    // A Picked log the RPC garbles is an error, never a burn quietly dropped.
    headTime = (day + 1) * 86400 + 2;
    garble = true;
    await assert.rejects(readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 4663, contract, fromBlock: 3_000_000n, day, sleep: async () => {} }), /could not be read whole/);
    garble = false;
    // A head no real chain has would make the read endless: refused before any log is asked for.
    headNumber = 2n ** 62n;
    ranges.length = 0;
    await assert.rejects(readBurns({ rpcUrl: `http://127.0.0.1:${port}`, chainId: 4663, contract, fromBlock: 3_000_000n, day }), /is not a real one/);
    assert.deepEqual(ranges, []);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('controller day with burns: credited in the log, the plan for tomorrow, the draft, and the checker', async () => {
  const ledger = readFileSync(join(import.meta.dirname, 'fixtures', 'receipts-ledger-p20.jsonl'), 'utf8');
  const first = parseLedger(ledger)[0];
  const day = utcDay(first.started_unix + first.seconds);
  const dir = mkdtempSync(join(tmpdir(), 'bombe-picks-'));
  const cfg: DailyConfig = {
    puzzle: 20, seed: 'bombe-v1', ledgerFile: join(dir, 'state', 'ledger.jsonl'), holdFile: join(dir, 'state', 'HOLD'),
    experimentDir: join(dir, 'state', 'experiments'), outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337,
    contract: null, siteUrl: 'https://example.test', gpu: null,
    picks: { contract: `0x${'00'.repeat(19)}01`, fromBlock: 0n, menuFile: MENU_FILE, planDir: join(dir, 'state', 'plans') },
  };
  const burns = [burn(A, 4, 10n ** 18n, 5), burn(B, 1, 3n * 10n ** 17n, 6), burn(C, 4, 10n ** 17n, 7)];
  const asked: number[] = [];
  const burnReader = async (d: number) => (asked.push(d), burns);
  const now = (day + 1) * 86400 + 3600;
  await runDay(cfg, { day, now, puller: async () => ({ ledger, hold: false }), receipt: false, burnReader });
  assert.deepEqual(asked, [day]);

  const date = dayDate(day);
  const bytes = readFileSync(join(cfg.outDir, `day-${date}.json`));
  const log = JSON.parse(bytes.toString('utf8'));
  assert.equal(log.burns.length, 3);
  assert.equal(log.picks.length, 1);
  assert.deepEqual(log.picks[0].burners, [{ address: A, amount: String(10n ** 18n) }, { address: C, amount: String(10n ** 17n) }]);
  assert.equal(log.picks[0].burned, String(11n * 10n ** 17n));
  assert.deepEqual(verifyDayLog(bytes).errors, []);

  // With the day's events read from chain (the site's checker and verify.ts --picks): every burn listed as the
  // chain has it, none missing, none added, none changed.
  assert.deepEqual(verifyDayLog(bytes, undefined, { burns }).errors, []);
  const parts = (r: ReturnType<typeof verifyDayLog>) => r.issues.map((i) => i.part);
  const unlisted = [...burns, burn(B, 2, 5n, 8)];
  assert.match(verifyDayLog(bytes, undefined, { burns: unlisted }).errors.join(), new RegExp(`^1 burn of day ${day} on chain missing from the log$`));
  assert.deepEqual(parts(verifyDayLog(bytes, undefined, { burns: unlisted })), ['burns']);
  assert.match(verifyDayLog(bytes, undefined, { burns: burns.slice(1) }).errors.join(), /^1 burn in the log not on chain$/);
  const changed = [burns[0], { ...burns[1], amount: String(4n * 10n ** 17n) }, burns[2]];
  assert.match(verifyDayLog(bytes, undefined, { burns: changed }).errors.join(), /^1 burn in the log unlike the event on chain$/);
  // a checksummed address is the same address
  const checksummed = burns.map((b) => ({ ...b, burner: `0x${b.burner.slice(2).toUpperCase()}` as `0x${string}` }));
  assert.deepEqual(verifyDayLog(bytes, undefined, { burns: checksummed }).errors, []);
  // the log must be the day its receipt and burns were read for (the site passes that day)
  const other = verifyDayLog(bytes, undefined, { day: day + 1 });
  assert.match(other.errors.join(), new RegExp(`this is day ${day}'s log, not day ${day + 1}'s`));
  assert.deepEqual([...new Set(parts(other))], ['file']);
  assert.deepEqual(verifyDayLog(bytes, undefined, { day }).errors, []);
  // a hostile file fails the check, it never throws (a number past 1e308, nesting deeper than the stack)
  for (const text of ['{"day":1e400}', `${'['.repeat(20000)}${']'.repeat(20000)}`, `{"a":${'{"a":'.repeat(20000)}1${'}'.repeat(20001)}`]) {
    const r = verifyDayLog(new TextEncoder().encode(text));
    assert.ok(r.errors.length > 0 && r.issues.every((i) => i.part === 'file'), text.slice(0, 20));
  }
  const { canonicalJson: canon } = await import('../src/daylog.ts');
  // What was checked all the way through, part by part: a reader calls only those passed.
  const full = verifyDayLog(bytes, undefined, { day, burns, menu: loadMenu() });
  assert.deepEqual(full.errors, []);
  assert.deepEqual([...full.checked].sort(), ['blocks', 'burns', 'file', 'picks', 'shares']);
  // a receipt's hash is compared before anything is parsed: a file that is not even a day log still fails it
  const wrong = { logHash: `0x${'11'.repeat(32)}` as `0x${string}`, keysChecked: 0n, shares: 0 };
  const nul = verifyDayLog(new TextEncoder().encode('null'), wrong);
  assert.ok(nul.issues.some((i) => i.part === 'receipt' && /does not match the receipt/.test(i.message)));
  assert.ok(!nul.checked.includes('receipt'));
  assert.match(verifyDayLog(new TextEncoder().encode('null'), null, { day }).errors.join(), new RegExp(`no receipt on chain for day ${day}`));
  // a log that stops early leaves the later parts unchecked, never passed
  const early = verifyDayLog(Buffer.from(canon({ ...log, puzzle: 0 })), undefined, { burns });
  assert.deepEqual(early.checked, []);
  const noBlocks = verifyDayLog(Buffer.from(canon({ ...log, blocks: null })));
  assert.match(noBlocks.errors.join(), /the blocks are not a list/);
  assert.ok(!noBlocks.checked.includes('blocks') && !noBlocks.checked.includes('shares'));
  const pastOrder = verifyDayLog(Buffer.from(canon({ ...log, blocks: [{ ...log.blocks[0], step: 999 }] })));
  assert.ok(!pastOrder.checked.includes('shares'));
  // block times are numbers, nothing else adds up to a time
  for (const bad of [{ seconds: null }, { started_unix: String(log.blocks[0].started_unix), seconds: String(log.blocks[0].seconds) }]) {
    const r = verifyDayLog(Buffer.from(canon({ ...log, blocks: [{ ...log.blocks[0], ...bad }] })));
    assert.match(r.errors.join(), /finished outside day/);
  }
  // the chain's burns are named by the day they were read for
  const misfiled = verifyDayLog(bytes, undefined, { day: day + 1, burns: [burn(B, 2, 5n, 9)] });
  assert.match(misfiled.errors.join(), new RegExp(`1 burn of day ${day + 1} on chain missing from the log`));
  // with the menu, a pick carries its entry's exact wording, a version the menu has had, and nothing more
  const menu = loadMenu();
  const reworded = { ...log, picks: [{ ...log.picks[0], task: "Send the day's GPU to rent out" }] };
  assert.match(verifyDayLog(Buffer.from(canon(reworded)), undefined, { menu }).errors.join(), /the pick's wording is not menu version/);
  assert.deepEqual(verifyDayLog(Buffer.from(canon(reworded))).errors, []); // without the menu: not compared
  const future = { ...log, picks: [{ ...log.picks[0], menu_version: menu.version + 6 }] };
  assert.match(verifyDayLog(Buffer.from(canon(future)), undefined, { menu }).errors.join(), /is not one there has been/);
  const extra = { ...log, picks: [{ ...log.picks[0], note: 'x' }] };
  assert.match(verifyDayLog(Buffer.from(canon(extra)), undefined, { menu }).errors.join(), /the pick is not what a pick holds/);
  // a quoted value is cut short: one huge field cannot make a huge message
  const huge = verifyDayLog(Buffer.from(canon({ ...log, format: 'A'.repeat(1_000_000) })));
  assert.ok(huge.errors.every((e) => e.length < 400), String(Math.max(...huge.errors.map((e) => e.length))));
  // the slow part reports its progress, ending on every share
  let seen: [number, number] = [0, 0];
  verifyDayLog(bytes, undefined, { progress: (d, t) => (seen = [d, t]) });
  assert.deepEqual(seen, [log.totals.shares, log.totals.shares]);
  // a share that is not one fails as a share, and only as one
  const bad = { ...log, blocks: [{ ...log.blocks[0], shares: [...log.blocks[0].shares.slice(0, -1), log.blocks[0].shares.at(-1).replace(/.$/, (c: string) => (c === '0' ? '1' : '0'))] }] };
  const { canonicalJson: cj } = await import('../src/daylog.ts');
  assert.deepEqual([...new Set(parts(verifyDayLog(Buffer.from(cj(bad)))))], ['shares']);

  const plan = JSON.parse(readFileSync(join(cfg.picks!.planDir, `${dayDate(day + 1)}.json`), 'utf8'));
  assert.deepEqual(plan, { idea: loadMenu().options[3].task, pick: '4' });
  const draft = readFileSync(join(cfg.outDir, `post-${date}.txt`), 'utf8');
  assert.match(draft, /picked with \$BOMBE burns by 0xa1a1…a1a1 and 1 other: An algorithm tweak\./);
  assert.ok(draft.trimEnd().endsWith(`https://example.test/?log=${date}#verify`));

  // A credit the burns do not give fails the public check.
  const forged = { ...log, picks: [{ ...log.picks[0], option: 1 }] };
  const { canonicalJson } = await import('../src/daylog.ts');
  assert.match(verifyDayLog(Buffer.from(canonicalJson(forged))).errors.join(), /not what the day's burns give/);
  const dropped = { ...log, picks: [] };
  assert.match(verifyDayLog(Buffer.from(canonicalJson(dropped))).errors.join(), /not what the day's burns give/);
  // One burn listed four times would flip the day to option 1 with a self-consistent credit.
  const b1 = log.burns[1];
  const padded = { ...log, burns: [log.burns[0], b1, b1, b1, b1, log.burns[2]] };
  padded.picks = dayPick(padded.burns, day, loadMenu())!.option === 1 ? [{ ...log.picks[0], ...dayPick(padded.burns, day, loadMenu()) }] : log.picks;
  assert.equal(padded.picks[0].option, 1);
  assert.match(verifyDayLog(Buffer.from(canonicalJson(padded))).errors.join(), /out of order or listed twice/);

  // An RPC failure closes nothing: no log, no plan.
  const d2 = mkdtempSync(join(tmpdir(), 'bombe-picks-'));
  const c2 = { ...cfg, outDir: join(d2, 'out'), ledgerFile: join(d2, 'ledger.jsonl'), picks: { ...cfg.picks!, planDir: join(d2, 'plans') } };
  await assert.rejects(runDay(c2, { day, now, puller: async () => ({ ledger, hold: false }), receipt: false, burnReader: async () => { throw new Error('rpc down'); } }), /rpc down/);
  assert.ok(!existsSync(c2.outDir) && !existsSync(c2.picks.planDir));
  assert.equal(postDraft(1, 71, 'x'), 'Checked 1 keys of Bitcoin puzzle #71 in one day. Log and on-chain receipt:\nx\n');
  for (const d of [dir, d2]) rmSync(d, { recursive: true });
});
