// SPDX-License-Identifier: AGPL-3.0-only
// End to end on a local anvil: deploy with the forge script, close a day from a ledger made by
// `bombe search`, post its receipt, check it with the CLI, then tamper one byte and see it fail.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createTestClient, http, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { dayDate, parseLedger, utcDay } from '../src/daylog.ts';
import { runDay } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { postReceipt } from '../src/receipt.ts';

const AGENT_DIR = join(import.meta.dirname, '..');
const CONTRACTS = join(AGENT_DIR, '..', 'contracts');
const have = (bin: string) => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
const skip = !(have('anvil') && have('forge')) && 'foundry not installed';

const port = 20000 + Math.floor(Math.random() * 20000);
const rpcUrl = `http://127.0.0.1:${port}`;
const anvil = skip ? null : spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
after(() => anvil?.kill());

const run = (args: string[]) => spawnSync(process.execPath, args, { cwd: AGENT_DIR, encoding: 'utf8' });

test('anvil: deploy, close a day, post, verify, tamper', { skip, timeout: 60_000 }, async () => {
  const pub = createPublicClient({ transport: http(rpcUrl) });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const ownerKey = generatePrivateKey();
  const agentKey = generatePrivateKey();
  const owner = privateKeyToAccount(ownerKey).address;
  const agent = privateKeyToAccount(agentKey).address;
  const testClient = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
  for (const a of [owner, agent]) await testClient.setBalance({ address: a, value: parseEther('1') });

  execFileSync('forge', ['script', 'script/Deploy.s.sol', '--rpc-url', rpcUrl, '--broadcast', '--private-key', ownerKey], {
    cwd: CONTRACTS,
    env: { ...process.env, BOMBE_OWNER: owner, BOMBE_AGENT: agent },
    stdio: 'pipe',
  });
  const broadcast = JSON.parse(readFileSync(join(CONTRACTS, 'broadcast', 'Deploy.s.sol', '31337', 'run-latest.json'), 'utf8'));
  const contract = broadcast.transactions[0].contractAddress as `0x${string}`;

  const ledger = readFileSync(join(import.meta.dirname, 'fixtures', 'receipts-ledger-p20.jsonl'), 'utf8');
  const first = parseLedger(ledger)[0];
  const day = utcDay(first.started_unix + first.seconds);
  const dir = mkdtempSync(join(tmpdir(), 'bombe-e2e-'));
  const cfg: DailyConfig = {
    puzzle: 20, seed: 'bombe-v1', ledgerFile: join(dir, 'state', 'ledger.jsonl'), holdFile: join(dir, 'state', 'HOLD'),
    experimentDir: join(dir, 'state', 'experiments'), outDir: join(dir, 'out'), rpcUrl, chainId: 31337, contract,
    siteUrl: 'https://example.test', gpu: null,
  };
  const now = (day + 1) * 86400 + 3600;
  const puller = async () => ({ ledger, hold: false });

  const r = await runDay(cfg, { day, now, puller, agentKey });
  assert.equal(r.receipt?.status, 'posted');
  assert.match(r.receipt!.tx!, /^0x[0-9a-f]{64}$/);
  const logFile = join(cfg.outDir, `day-${dayDate(day)}.json`);

  // anvil has no BombePicks: an address with no code reads as a day with no burns, so the checker never
  // reaches for deployed.json's real one on chain 4663.
  const local = ['--rpc', rpcUrl, '--contract', contract, '--chain-id', '31337', '--picks', `0x${'0'.repeat(39)}1`, '--from-block', '0'];
  const ok = run(['src/verify.ts', logFile, ...local]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /receipt matches/);

  // One byte changed anywhere breaks the check.
  const bad = join(dir, 'tampered.json');
  copyFileSync(logFile, bad);
  const bytes = readFileSync(bad);
  const at = bytes.indexOf('"seconds":') + 10;
  bytes[at] = bytes[at] === 0x30 ? 0x31 : 0x30;
  writeFileSync(bad, bytes);
  const fail = run(['src/verify.ts', bad, ...local]);
  assert.equal(fail.status, 1, fail.stdout);
  assert.match(fail.stdout, /does not match the receipt/);

  // Never twice: a rerun reuses the record, and without the record the chain is checked first.
  const nonce = await pub.getTransactionCount({ address: agent });
  const again = await runDay(cfg, { day, now, puller, agentKey });
  assert.equal(again.receipt?.tx, r.receipt!.tx);
  const recordFile = join(cfg.outDir, `receipt-${dayDate(day)}.json`);
  unlinkSync(recordFile);
  const base = { rpcUrl, chainId: 31337, contract, day, logHash: r.logHash!, keysChecked: 524288, shares: first.shares.length, holdFile: cfg.holdFile, recordFile, agentKey };
  assert.equal((await postReceipt(base)).status, 'posted');
  assert.equal(await pub.getTransactionCount({ address: agent }), nonce);
  await assert.rejects(postReceipt({ ...base, logHash: `0x${'22'.repeat(32)}`, recordFile: join(dir, 'other.json') }), /another hash/);

  // Only the agent can post, and the key never shows in the error.
  const err = await postReceipt({ ...base, day: day + 1, recordFile: join(dir, 'owner.json'), agentKey: ownerKey }).catch((e: Error) => e);
  assert.ok(err instanceof Error && !err.message.includes(ownerKey.slice(2)));
  assert.equal(await pub.getTransactionCount({ address: owner }), 1);

  // HOLD stops a receipt even when everything else is ready.
  writeFileSync(cfg.holdFile, '');
  await assert.rejects(postReceipt({ ...base, day: day + 2, recordFile: join(dir, 'hold.json') }), /HOLD/);
  assert.ok(!existsSync(join(dir, 'hold.json')));
  rmSync(dir, { recursive: true });
});
