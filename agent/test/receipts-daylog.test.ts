// SPDX-License-Identifier: AGPL-3.0-only
// The day log, the order and share checks, and the controller day without a chain.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDayLog, canonicalJson, logHash, parseLedger, serializeDayLog, utcDay, dayDate, dateDay } from '../src/daylog.ts';
import type { LedgerLine } from '../src/daylog.ts';
import { blockOrder, hash160, leadingZeroBits, verifyDayLog } from '../src/verify.ts';
// The site's own wording of a key count (the page a daily post links to).
import { keysWord } from '../../site/src/live.ts';
import { humanCount, mergeLedger, pullOverSsh, runDay } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { redact } from '../src/receipt.ts';

const FIX = join(import.meta.dirname, 'fixtures');
const BOMBE = join(import.meta.dirname, '..', '..', 'engine', 'target', 'release', 'bombe');
const ledgerText = readFileSync(join(FIX, 'receipts-ledger-p20.jsonl'), 'utf8');
const fixture = parseLedger(ledgerText);
const DAY = utcDay(fixture[0].started_unix + fixture[0].seconds);

test('order matches the engine: pinned vector and vectors checked by bombe', () => {
  assert.equal(blockOrder('bombe-v1', 30)(0n), 646528987n);
  const vectors = JSON.parse(readFileSync(join(FIX, 'receipts-order-vectors.json'), 'utf8')) as { seed: string; bits: number; step: string; block: string }[];
  assert.ok(vectors.some((v) => v.bits % 2 === 1) && vectors.some((v) => v.bits === 63));
  for (const v of vectors) assert.equal(blockOrder(v.seed, v.bits)(BigInt(v.step)), BigInt(v.block), JSON.stringify(v));
  // A permutation at small widths, odd ones included (cycle walking).
  for (const bits of [0, 1, 5, 8]) {
    const o = blockOrder('t', bits);
    const seen = new Set(Array.from({ length: 2 ** bits }, (_, i) => o(BigInt(i))));
    assert.equal(seen.size, 2 ** bits);
  }
});

test('the vectors are the engine order: bombe verify-shares accepts them and rejects a changed one', { skip: !existsSync(BOMBE) && 'engine not built' }, () => {
  const vectors = JSON.parse(readFileSync(join(FIX, 'receipts-order-vectors.json'), 'utf8')) as { seed: string; bits: number; step: string; block: string }[];
  const dir = mkdtempSync(join(tmpdir(), 'bombe-vec-'));
  // Block index widths come from the puzzle: order bits = n - 41 above #41.
  const line = (v: (typeof vectors)[0], block: string) =>
    `{"puzzle":${v.bits + 41},"seed":${JSON.stringify(v.seed)},"step":${v.step},"block":${block},"block_bits":40,"keys":1099511627776,"share_bits":36,"shares":[],"started_unix":0,"seconds":0.0,"backend":"cpu","engine":"0.1.0"}`;
  const good = join(dir, 'good.jsonl');
  writeFileSync(good, vectors.map((v) => line(v, v.block)).join('\n') + '\n');
  assert.match(execFileSync(BOMBE, ['verify-shares', good], { encoding: 'utf8' }), new RegExp(`^${vectors.length} blocks`, 'm'));
  const v = vectors.find((x) => x.bits === 30)!;
  const bad = join(dir, 'bad.jsonl');
  writeFileSync(bad, line(v, String(BigInt(v.block) ^ 1n)) + '\n');
  assert.throws(() => execFileSync(BOMBE, ['verify-shares', bad], { stdio: 'pipe' }));
  rmSync(dir, { recursive: true });
});

test('hash160 and zero bits on a known key', () => {
  // Puzzle #1: key 1, address 1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH.
  assert.equal(Buffer.from(hash160(1n)).toString('hex'), '751e76e8199196d454941c45d1b3a323f1433bd6');
  assert.equal(leadingZeroBits(Uint8Array.of(0, 0, 0x10)), 19);
  assert.equal(leadingZeroBits(Uint8Array.of(0x80)), 0);
});

test('canonical JSON: sorted keys, no whitespace, stable', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x"'], c: { z: 0, y: 1.5 } }), '{"a":[true,null,"x\\""],"b":1,"c":{"y":1.5,"z":0}}');
  assert.throws(() => canonicalJson({ a: NaN }));
});

test('ledger: a torn last line waits, a bad middle line is an error', () => {
  const two = ledgerText + ledgerText.slice(0, 40);
  assert.equal(parseLedger(two).length, 1);
  assert.throws(() => parseLedger('{bad}\n' + ledgerText));
  assert.equal(mergeLedger(ledgerText, ledgerText + '{"torn'), ledgerText);
  assert.equal(mergeLedger('', ledgerText), ledgerText);
});

test('day log from a bombe ledger verifies, and tampering fails', () => {
  const log = buildDayLog({ lines: fixture, day: DAY, puzzle: 20, seed: 'bombe-v1', experiment: { idea: 'x', kept: false } });
  assert.equal(log.totals.blocks, 1);
  assert.equal(log.totals.shares, fixture[0].shares.length);
  assert.equal(log.totals.work_estimate, fixture[0].shares.length * 2 ** 15);
  assert.deepEqual([log.burns, log.picks], [[], []]);
  const bytes = serializeDayLog(log);
  const ok = verifyDayLog(bytes, { logHash: logHash(bytes), keysChecked: BigInt(log.totals.keys), shares: log.totals.shares });
  assert.deepEqual(ok.errors, []);

  // Another day holds none of it; a different seed or puzzle is not this log's.
  assert.equal(buildDayLog({ lines: fixture, day: DAY + 1, puzzle: 20, seed: 'bombe-v1' }).totals.blocks, 0);
  assert.equal(buildDayLog({ lines: fixture, day: DAY, puzzle: 20, seed: 'other' }).totals.blocks, 0);

  const forge = (edit: (l: typeof log) => void) => {
    const l = structuredClone(log);
    edit(l);
    return verifyDayLog(serializeDayLog(l)).errors;
  };
  assert.ok(forge((l) => (l.blocks[0].shares[0] = (BigInt(`0x${l.blocks[0].shares[0]}`) + 1n).toString(16).padStart(64, '0'))).length > 0);
  assert.ok(forge((l) => (l.blocks[0].shares[0] = '0'.repeat(63) + '1')).length > 0);
  assert.ok(forge((l) => (l.totals.keys += 1)).length > 0);
  assert.ok(forge((l) => (l.blocks[0].block = 1)).length > 0);
  assert.ok(forge((l) => (l.date = '2000-01-01')).length > 0);
  // A reformatted file is not the hashed file.
  assert.ok(verifyDayLog(Buffer.from(JSON.stringify(log, null, 1))).errors.some((e) => e.includes('canonical')));
  // The receipt must match.
  assert.ok(verifyDayLog(bytes, { logHash: `0x${'11'.repeat(32)}`, keysChecked: BigInt(log.totals.keys), shares: log.totals.shares }).errors.length > 0);
  assert.ok(verifyDayLog(bytes, null).errors.length > 0);
});

test('a block re-run on a fresh instance is not counted again', () => {
  const l71 = (step: number, end: number): LedgerLine => ({
    puzzle: 71, seed: 's', step, block: Number(blockOrder('s', 30)(BigInt(step))), block_bits: 40, keys: 2 ** 40,
    share_bits: 36, shares: [], started_unix: end - 100, seconds: 100, backend: 'cuda', engine: '0.1.0',
  });
  const d = 20000;
  const lines = [l71(0, d * 86400 + 500), l71(1, d * 86400 + 900), l71(0, (d + 1) * 86400 + 50), l71(2, (d + 1) * 86400 + 60)];
  assert.deepEqual(buildDayLog({ lines, day: d, puzzle: 71, seed: 's' }).blocks.map((b) => b.step), [0, 1]);
  const next = buildDayLog({ lines, day: d + 1, puzzle: 71, seed: 's' });
  assert.deepEqual(next.blocks.map((b) => b.step), [2]);
  assert.deepEqual(verifyDayLog(serializeDayLog(next)).errors, []);
  assert.throws(() => buildDayLog({ lines: [{ ...l71(3, d * 86400), keys: 5 }], day: d, puzzle: 71, seed: 's' }));
});

test('dates, counts, redaction', () => {
  assert.equal(dayDate(dateDay('2026-11-29')), '2026-11-29');
  assert.throws(() => dateDay('2026-02-30'));
  assert.equal(humanCount(263_400_000_000_000), '263.4 trillion');
  assert.equal(humanCount(2e9), '2 billion');
  // the post and the page it links to word a day the same: every whole-block #71 day up to 2,000 blocks
  for (let b = 1n; b <= 2000n; b++) assert.equal(humanCount(Number(b << 40n)), keysWord(b << 40n).replace(/\u00a0/g, ' '));
  const key = `0x${'ab'.repeat(32)}`;
  assert.ok(!redact(new Error(`bad ${key} and ${key.slice(2)}`), key).message.includes('abab'));
});

function cfgIn(dir: string): DailyConfig {
  return {
    puzzle: 20, seed: 'bombe-v1', ledgerFile: join(dir, 'state', 'ledger.jsonl'), holdFile: join(dir, 'state', 'HOLD'),
    experimentDir: join(dir, 'state', 'experiments'), outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337,
    contract: null, siteUrl: 'https://example.test', gpu: null,
  };
}

test('controller day without a chain: files, draft, no rewrite, HOLD stays silent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-day-'));
  const cfg = cfgIn(dir);
  const now = (DAY + 1) * 86400 + 3600;
  const puller = async () => ({ ledger: ledgerText, hold: false });
  await assert.rejects(runDay(cfg, { day: DAY, now: (DAY + 1) * 86400 + 5, puller, receipt: false }), /not ended/);
  const r = await runDay(cfg, { day: DAY, now, puller, receipt: false });
  const logFile = join(cfg.outDir, `day-${dayDate(DAY)}.json`);
  assert.equal(readFileSync(`${logFile}.sha256`, 'utf8'), `${r.logHash!.slice(2)}  day-${dayDate(DAY)}.json\n`);
  assert.deepEqual(verifyDayLog(readFileSync(logFile)).errors, []);
  const draft = readFileSync(join(cfg.outDir, `post-${dayDate(DAY)}.txt`), 'utf8');
  assert.match(draft, /^Checked 524,288 keys of Bitcoin puzzle #20 in one day\./);
  assert.ok(draft.includes(`https://example.test/?log=${dayDate(DAY)}#verify`));
  // Idempotent rerun; a changed day is refused.
  await runDay(cfg, { day: DAY, now, puller, receipt: false });
  writeFileSync(logFile, '{}');
  await assert.rejects(runDay(cfg, { day: DAY, now, puller, receipt: false }), /never rewritten/);
  // Without a contract the receipt step refuses rather than skipping silently.
  await assert.rejects(runDay(cfgIn(mkdtempSync(join(tmpdir(), 'bombe-day-'))), { day: DAY, now, puller }), /BOMBE_RECEIPTS/);

  // A HOLD on the box: nothing built, the flag is copied here and sticks.
  const d2 = mkdtempSync(join(tmpdir(), 'bombe-hold-'));
  const c2 = cfgIn(d2);
  const held = await runDay(c2, { day: DAY, now, puller: async () => ({ ledger: ledgerText, hold: true }) });
  assert.equal(held.held, true);
  assert.ok(existsSync(c2.holdFile) && !existsSync(c2.outDir));
  const again = await runDay(c2, { day: DAY, now, puller });
  assert.equal(again.held, true);
  assert.ok(!existsSync(c2.outDir));
  for (const d of [dir, d2]) rmSync(d, { recursive: true });
});

test('pull over SSH reads the runner layout and treats a key file as HOLD', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-ssh-'));
  const box = join(dir, 'home');
  mkdirSync(join(box, 'bombe', 'state'), { recursive: true });
  writeFileSync(join(box, 'bombe', 'state', 'ledger.jsonl'), ledgerText);
  // A stand-in ssh: runs the remote command in the fake home, after the 11 option words.
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh\ncd "${box}" && eval "\${12}"\n`);
  chmodSync(join(dir, 'ssh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    const gpu = { host: 'box', port: 22, sshKey: '/nonexistent', root: 'bombe' };
    assert.deepEqual(await pullOverSsh(gpu), { ledger: ledgerText, hold: false });
    mkdirSync(join(box, 'bombe', 'secret'));
    writeFileSync(join(box, 'bombe', 'secret', 'bombe-found-71.key'), '');
    assert.equal((await pullOverSsh(gpu)).hold, true);
    rmSync(join(box, 'bombe', 'secret'), { recursive: true });
    // where gpu-check's bench (run from engine/, no --found-file) leaves its key file
    mkdirSync(join(box, 'bombe', 'engine'));
    writeFileSync(join(box, 'bombe', 'engine', 'bombe-found-71.key'), '');
    assert.equal((await pullOverSsh(gpu)).hold, true);
    rmSync(join(box, 'bombe', 'engine'), { recursive: true });
    writeFileSync(join(box, 'bombe', 'state', 'HOLD'), '');
    assert.deepEqual(await pullOverSsh(gpu), { ledger: '', hold: true });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  }
});

test('checker CLI: flags in any order, a malformed file is a failed check (exit 1), not a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-cli-'));
  const log = buildDayLog({ lines: fixture, day: DAY, puzzle: 20, seed: 'bombe-v1' });
  const cli = (file: string, ...flags: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'verify.ts'), ...flags, file], { encoding: 'utf8' });
  const write = (name: string, v: unknown) => {
    writeFileSync(join(dir, name), canonicalJson(v));
    return join(dir, name);
  };
  assert.equal(cli(write('ok.json', log), '--offline').status, 0);
  const pastEnd = structuredClone(log);
  pastEnd.blocks[0].step = 5; // #20 has one block: step 5 does not exist
  const wrapped = structuredClone(log) as unknown as { blocks: { shares: unknown[] }[] };
  wrapped.blocks[0].shares[0] = [wrapped.blocks[0].shares[0]];
  for (const [name, v] of [['past-end', pastEnd], ['wrapped', wrapped], ['null', null], ['blocks', { ...log, blocks: 7 }]] as const) {
    const r = cli(write(`${name}.json`, v), '--offline');
    assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /FAIL/);
  }
  assert.equal(cli(join(dir, 'ok.json'), '--nope').status, 2);
  rmSync(dir, { recursive: true });
});

test('controller day: a log that fails the checker, or a ledger of another search, is never written', async () => {
  const forged = structuredClone(fixture);
  forged[0].shares[0] = (BigInt(`0x${forged[0].shares[0]}`) + 1n).toString(16).padStart(64, '0');
  const text = (ls: LedgerLine[]) => ls.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const now = (DAY + 1) * 86400 + 3600;
  for (const [ledger, why] of [[text(forged), /fails its own check/], [text([{ ...fixture[0], seed: 'typo' }]), /not puzzle #20/]] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'bombe-gate-'));
    const cfg = cfgIn(dir);
    await assert.rejects(runDay(cfg, { day: DAY, now, puller: async () => ({ ledger, hold: false }), receipt: false }), why);
    assert.ok(!existsSync(cfg.outDir));
    rmSync(dir, { recursive: true });
  }
});

test('pull over SSH: a HOLD that appears while the ledger is copied stops the pull', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-ssh-race-'));
  const box = join(dir, 'home');
  mkdirSync(join(box, 'bombe', 'state'), { recursive: true });
  writeFileSync(join(box, 'bombe', 'state', 'ledger.jsonl'), ledgerText);
  // The find lands right after the copy: the stand-in ssh sets HOLD once it has run `cat`.
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh\ncd "${box}" && eval "\${12}"\ncase "\${12}" in cat*) : > bombe/state/HOLD;; esac\n`);
  chmodSync(join(dir, 'ssh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    assert.deepEqual(await pullOverSsh({ host: 'box', port: 22, sshKey: '/nonexistent', root: 'bombe' }), { ledger: '', hold: true });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  }
});

test('same day, same bytes: line order and the key order of the report do not change the log', () => {
  const l71 = (step: number): LedgerLine => ({
    puzzle: 71, seed: 's', step, block: Number(blockOrder('s', 30)(BigInt(step))), block_bits: 40, keys: 2 ** 40,
    share_bits: 36, shares: [], started_unix: 20000 * 86400 + step, seconds: 1.25, backend: 'cuda', engine: '0.1.0',
  });
  const lines = [0, 1, 2, 3].map(l71);
  const a = serializeDayLog(buildDayLog({ lines, day: 20000, puzzle: 71, seed: 's', experiment: { kept: true, mkeys: { before: 1.5, after: 2 } } }));
  const b = serializeDayLog(buildDayLog({ lines: [...lines].reverse(), day: 20000, puzzle: 71, seed: 's', experiment: { mkeys: { after: 2.0, before: 1.5 }, kept: true } }));
  assert.ok(Buffer.from(a).equals(b));
  const text = Buffer.from(a).toString('utf8');
  assert.equal(text, canonicalJson(JSON.parse(text)));
});
