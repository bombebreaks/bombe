// SPDX-License-Identifier: AGPL-3.0-only
// End to end on a local anvil: a mock $BOMBE and BombePicks (deployed with its forge script and
// the menu's ids), burns from two wallets across three UTC days, then the controller closes the
// middle day: the indexer finds that day's burns only, the tally credits the winners, the day log
// passes the public check and tomorrow's plan carries the menu's wording.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, parseAbi, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import { dayDate, parseLedger } from '../src/daylog.ts';
import { runDay } from '../src/daily.ts';
import type { DailyConfig } from '../src/daily.ts';
import { verifyDayLog } from '../src/verify.ts';
import { picksAbi } from '../src/picks/indexer.ts';
import { loadMenu, MENU_FILE, openIds } from '../src/picks/tally.ts';

const AGENT_DIR = join(import.meta.dirname, '..');
const CONTRACTS = join(AGENT_DIR, '..', 'contracts');
const have = (bin: string) => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
const skip = !(have('anvil') && have('forge')) && 'foundry not installed';

const port = 20000 + Math.floor(Math.random() * 20000);
const rpcUrl = `http://127.0.0.1:${port}`;
const anvil = skip ? null : spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
after(() => anvil?.kill());

const tokenAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const DEAD = '0x000000000000000000000000000000000000dEaD';

test('anvil: two wallets burn, the day closes, burners are credited, the plan is the menu entry', { skip, timeout: 120_000 }, async () => {
  const chain = defineChain({ id: 31337, name: 'anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 50 });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const testClient = createTestClient({ chain, mode: 'anvil', transport: http(rpcUrl) });
  const [ownerKey, aliceKey, bobKey] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
  const [owner, alice, bob] = [ownerKey, aliceKey, bobKey].map((k) => privateKeyToAccount(k));
  for (const a of [owner, alice, bob]) await testClient.setBalance({ address: a.address, value: parseEther('1') });
  const send = async (account: PrivateKeyAccount, address: `0x${string}`, abi: typeof tokenAbi | typeof picksAbi, functionName: string, args: unknown[]) => {
    const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
    // Simulate first, as the real controller does: a refused pick never reaches the chain.
    const { request } = await pub.simulateContract({ account, address, abi, functionName, args } as never);
    const hash = await wallet.writeContract(request as never);
    const r = await pub.waitForTransactionReceipt({ hash });
    assert.equal(r.status, 'success');
    return r;
  };

  // A private build dir, so this test never races the receipts test over contracts/out.
  const dir = mkdtempSync(join(tmpdir(), 'bombe-picks-e2e-'));
  const build = ['--out', join(dir, 'forge-out'), '--cache-path', join(dir, 'forge-cache')];
  execFileSync('forge', ['build', ...build], { cwd: CONTRACTS, stdio: 'pipe' });
  const artifact = JSON.parse(readFileSync(join(dir, 'forge-out', 'MockToken.sol', 'MockToken.json'), 'utf8'));
  const ownerWallet = createWalletClient({ account: owner, chain, transport: http(rpcUrl) });
  const deployTx = await ownerWallet.deployContract({ abi: tokenAbi, bytecode: artifact.bytecode.object });
  const token = (await pub.waitForTransactionReceipt({ hash: deployTx })).contractAddress!;

  const menu = loadMenu();
  execFileSync('forge', ['script', 'script/DeployPicks.s.sol', '--rpc-url', rpcUrl, '--broadcast', '--private-key', ownerKey, ...build], {
    cwd: CONTRACTS,
    env: { ...process.env, BOMBE_TOKEN: token, BOMBE_OWNER: owner.address, BOMBE_PICK_OPTIONS: openIds(menu) },
    stdio: 'pipe',
  });
  const broadcast = JSON.parse(readFileSync(join(CONTRACTS, 'broadcast', 'DeployPicks.s.sol', '31337', 'run-latest.json'), 'utf8'));
  const picks = broadcast.transactions[0].contractAddress as `0x${string}`;
  const deployBlock = BigInt(broadcast.receipts[0].blockNumber);
  assert.equal((await pub.readContract({ address: picks, abi: picksAbi, functionName: 'token' })).toLowerCase(), token.toLowerCase());
  for (const o of menu.options) assert.equal((await pub.readContract({ address: picks, abi: picksAbi, functionName: 'options', args: [o.id] }))[0], 1);

  for (const a of [alice, bob]) {
    await send(owner, token, tokenAbi, 'mint', [a.address, parseEther('1000')]);
    await send(a, token, tokenAbi, 'approve', [picks, 2n ** 256n - 1n]);
  }
  const ZERO = `0x${'0'.repeat(64)}`;
  const day = Math.floor(Date.now() / 86_400_000) + 3;
  const at = async (t: number) => testClient.setNextBlockTimestamp({ timestamp: BigInt(t) });

  // The day before: does not count for day D.
  await at(day * 86400 - 60);
  await send(alice, picks, picksAbi, 'pick', [2, parseEther('500'), ZERO]);
  // Day D: options 4 and 2 tie at 50; option 4's first burn is earlier, so it wins.
  await at(day * 86400 + 3600);
  await send(alice, picks, picksAbi, 'pick', [4, parseEther('30'), ZERO]);
  await at(day * 86400 + 7200);
  await send(bob, picks, picksAbi, 'pick', [2, parseEther('50'), ZERO]);
  await at(day * 86400 + 10800);
  await send(bob, picks, picksAbi, 'pick', [4, parseEther('20'), ZERO]);
  // A retired option is refused before anything is sent.
  await send(owner, picks, picksAbi, 'retireOption', [6]);
  await assert.rejects(send(alice, picks, picksAbi, 'pick', [6, 1n, ZERO]), /OptionNotOpen|revert/);
  // The day after: does not count either.
  await at((day + 1) * 86400 + 5);
  await send(bob, picks, picksAbi, 'pick', [1, parseEther('900'), ZERO]);

  const bal = (a: `0x${string}`) => pub.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [a] });
  assert.equal(await bal(picks), 0n);
  assert.equal(await bal(DEAD), parseEther('1500'));
  assert.equal(await bal(alice.address), parseEther('470'));

  // Close day D. The ledger fixture is moved into day D: its shares depend on the block, not the clock.
  const line = parseLedger(readFileSync(join(import.meta.dirname, 'fixtures', 'receipts-ledger-p20.jsonl'), 'utf8'))[0];
  const ledger = `${JSON.stringify({ ...line, started_unix: day * 86400 + 100 })}\n`;
  const cfg: DailyConfig = {
    puzzle: 20, seed: 'bombe-v1', ledgerFile: join(dir, 'state', 'ledger.jsonl'), holdFile: join(dir, 'state', 'HOLD'),
    experimentDir: join(dir, 'state', 'experiments'), outDir: join(dir, 'out'), rpcUrl, chainId: 31337, contract: null,
    siteUrl: 'https://example.test', gpu: null,
    picks: { contract: picks, fromBlock: deployBlock, menuFile: MENU_FILE, planDir: join(dir, 'state', 'plans') },
  };
  const r = await runDay(cfg, { day, now: (day + 1) * 86400 + 3600, puller: async () => ({ ledger, hold: false }), receipt: false });
  assert.equal(r.held, false);

  const bytes = readFileSync(join(cfg.outDir, `day-${dayDate(day)}.json`));
  assert.deepEqual(verifyDayLog(bytes).errors, []);
  const log = JSON.parse(bytes.toString('utf8'));
  assert.equal(log.totals.blocks, 1);
  assert.deepEqual(log.burns.map((b: { option: number; amount: string }) => [b.option, b.amount]), [
    [4, String(parseEther('30'))],
    [2, String(parseEther('50'))],
    [4, String(parseEther('20'))],
  ]);
  assert.equal(log.picks.length, 1);
  const p = log.picks[0];
  assert.deepEqual([p.day, p.option, p.burned, p.menu_version], [day + 1, 4, String(parseEther('50')), menu.version]);
  assert.deepEqual(p.burners, [
    { address: alice.address, amount: String(parseEther('30')) },
    { address: bob.address, amount: String(parseEther('20')) },
  ]);

  const plan = JSON.parse(readFileSync(join(cfg.picks!.planDir, `${dayDate(day + 1)}.json`), 'utf8'));
  assert.deepEqual(plan, { idea: menu.options.find((o) => o.id === 4)!.task, pick: '4' });
  const draft = readFileSync(join(cfg.outDir, `post-${dayDate(day)}.txt`), 'utf8');
  assert.ok(draft.includes(`by ${alice.address.slice(0, 6)}…${alice.address.slice(-4)} and 1 other: An algorithm tweak.`), draft);
  rmSync(dir, { recursive: true });
});
