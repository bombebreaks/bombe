// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDay } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { dateDay } from '../src/daylog.ts';

test('runDay: no receipt before the search started; a posted day is returned as it is, without a pull', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-guards-'));
  try {
    const state = join(dir, 'state');
    mkdirSync(state, { recursive: true });
    // One line of puzzle 20, seed bombe-v1, ending 2026-11-29.
    writeFileSync(join(state, 'ledger.jsonl'), readFileSync(join(import.meta.dirname, 'fixtures', 'receipts-ledger-p20.jsonl'), 'utf8'));
    const cfg: DailyConfig = { puzzle: 20, seed: 'bombe-v1', ledgerFile: join(state, 'ledger.jsonl'), holdFile: join(state, 'HOLD'), experimentDir: join(state, 'experiments'), outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337, contract: null, siteUrl: 'https://example.test', gpu: null, picks: null };
    const now = Date.UTC(2026, 11, 2) / 1000;
    const pull = { puller: async () => ({ ledger: '', hold: false }), receipt: false, now };
    const before = await runDay(cfg, { ...pull, day: dateDay('2026-11-28') });
    assert.deepEqual([before.logHash, before.files, existsSync(cfg.outDir)], [undefined, [], false]);
    const closed = await runDay(cfg, { ...pull, day: dateDay('2026-11-29') });
    assert.ok(closed.logHash);
    const rec = { day: dateDay('2026-11-29'), logHash: closed.logHash, keysChecked: '524288', shares: 12, chainId: 31337, contract: `0x${'1'.repeat(40)}`, tx: `0x${'a'.repeat(64)}`, status: 'posted' };
    writeFileSync(join(cfg.outDir, 'receipt-2026-11-29.json'), JSON.stringify(rec));
    // A report that lands after the close would change the bytes; a posted day must not be rebuilt.
    mkdirSync(cfg.experimentDir, { recursive: true });
    writeFileSync(join(cfg.experimentDir, '2026-11-29.json'), '{"late":true}');
    const again = await runDay(cfg, { day: dateDay('2026-11-29'), now, puller: async () => assert.fail('a posted day pulled') });
    assert.equal(again.receipt?.tx, rec.tx);
    // Sent but its wait ran out: the record is finished from the chain (a dead RPC here), the log is never rebuilt.
    writeFileSync(join(cfg.outDir, 'receipt-2026-11-29.json'), JSON.stringify({ ...rec, status: 'pending' }));
    const sent = { day: dateDay('2026-11-29'), now, puller: async () => assert.fail('a sent day pulled') };
    assert.equal((await runDay(cfg, { ...sent, receipt: false })).receipt?.status, 'pending');
    await assert.rejects(runDay(cfg, sent), (e: Error) => !/never rewritten/.test(e.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDay: a receipt that fails loses neither the post draft nor the box-gone alert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bombe-guards-'));
  try {
    const state = join(dir, 'state');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'ledger.jsonl'), readFileSync(join(import.meta.dirname, 'fixtures', 'receipts-ledger-p20.jsonl'), 'utf8'));
    // A contract on a dead RPC: postReceipt throws, as a wait that runs out after the send does.
    const cfg: DailyConfig = { puzzle: 20, seed: 'bombe-v1', ledgerFile: join(state, 'ledger.jsonl'), holdFile: join(state, 'HOLD'), experimentDir: join(state, 'experiments'), outDir: join(dir, 'out'), rpcUrl: 'http://127.0.0.1:1', chainId: 31337, contract: `0x${'1'.repeat(40)}`, siteUrl: 'https://example.test', gpu: null, picks: null };
    const gone = { day: dateDay('2026-11-29'), now: Date.UTC(2026, 11, 2) / 1000, puller: async () => { throw new Error('box unreachable'); }, boxLive: async () => false, alerts: { env: {} } };
    await assert.rejects(runDay(cfg, gone));
    assert.ok(existsSync(join(cfg.outDir, 'post-2026-11-29.txt')));
    assert.match(readFileSync(join(state, 'alerts.log'), 'utf8'), /day 2026-11-29 closed from the controller's copy/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
