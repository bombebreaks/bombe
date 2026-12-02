// SPDX-License-Identifier: AGPL-3.0-only
// The receipt checker. Given a published day log, it recomputes the log's hash, compares it with
// the receipt on Robinhood Chain, and re-checks every share on its own, without the engine: each
// share key must lie in the block the public order gives for its step and hash to S zero bits.
// With BombePicks it also checks that the log lists every burn of its day. The checks themselves
// are check.ts, the same code the site runs in a browser.
// Usage: node src/verify.ts <day-log.json> [--rpc <url>] [--contract <address>]
//        [--picks <address> --from-block <n>] [--chain-id <id>] [--offline]

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPublicClient, http } from 'viem';
import type { DayLog } from './daylog.ts';
import { receiptsAbi } from './receipt.ts';
import { readBurns } from './picks/indexer.ts';
import { loadMenu } from './picks/tally.ts';
import type { Burn } from './picks/tally.ts';
import { verifyDayLog } from './check.ts';
import type { OnChainReceipt } from './check.ts';
import deployed from './deployed.json' with { type: 'json' };

export { blockOrder, hash160, leadingZeroBits, verifyDayLog } from './check.ts';
export type { Check, CheckOptions, OnChainReceipt, Part } from './check.ts';

/** The deployed BombeReceipts on Robinhood Chain (deployed.json); null until it is deployed. */
export const RECEIPTS_ADDRESS = deployed.receipts as `0x${string}` | null;
export const RPC_URL: string = deployed.rpc;

/** Reads day `day`'s receipt; null when that day has none. */
export async function readReceipt(rpcUrl: string, contract: `0x${string}`, day: number): Promise<OnChainReceipt | null> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const [h, k, s] = await client.readContract({ address: contract, abi: receiptsAbi, functionName: 'receipt', args: [day] });
  return /^0x0{64}$/.test(h) ? null : { logHash: h, keysChecked: k, shares: s };
}

const USAGE =
  'usage: node src/verify.ts <day-log.json> [--rpc <url>] [--contract <address>] [--picks <address> --from-block <n>] [--chain-id <id>] [--offline]';
const isAddress = (a: unknown): a is `0x${string}` => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);

async function main(argv: string[]): Promise<number> {
  const { values: opt, positionals } = parseArgs({
    args: argv,
    options: {
      rpc: { type: 'string' },
      contract: { type: 'string' },
      picks: { type: 'string' },
      'from-block': { type: 'string' },
      'chain-id': { type: 'string' },
      offline: { type: 'boolean' },
    },
    allowPositionals: true,
  });
  const file = positionals[0];
  if (!file || positionals.length > 1) {
    console.error(USAGE);
    return 2;
  }
  const bytes = readFileSync(file);
  let day: unknown;
  try {
    day = (JSON.parse(bytes.toString('utf8')) as DayLog | null)?.day;
  } catch {
    // verifyDayLog reports the bad file below.
  }
  // A file without a valid day can have no receipt and no burns; that is a failed check, not a usage error.
  const valid = Number.isInteger(day) && (day as number) >= 0 && (day as number) < 2 ** 32;
  const rpcUrl = opt.rpc ?? RPC_URL;
  let chain: OnChainReceipt | null | undefined;
  let burns: Burn[] | null = null;
  if (!opt.offline) {
    const contract = opt.contract ?? RECEIPTS_ADDRESS;
    if (!isAddress(contract)) {
      console.error('no receipts contract: pass --contract <address>, or --offline to check the file alone');
      return 2;
    }
    chain = valid ? await readReceipt(rpcUrl, contract, day as number) : null;
    const picks = opt.picks ?? deployed.picks;
    if (picks !== null) {
      const from = opt['from-block'] ?? deployed.picks_from_block;
      const chainId = Number(opt['chain-id'] ?? deployed.chain_id);
      if (!isAddress(picks) || from === null || !/^[0-9]+$/.test(String(from)) || !Number.isSafeInteger(chainId)) {
        console.error('--picks needs an address, --from-block the block it was deployed in and --chain-id a number');
        return 2;
      }
      // readBurns refuses a chain whose head has not passed the day's end: its last burns could still be missing
      if (valid) burns = await readBurns({ rpcUrl, chainId, contract: picks, fromBlock: BigInt(from), day: day as number });
    }
  }
  // The menu this checkout carries: a pick of its version must hold its exact wording.
  const r = verifyDayLog(bytes, chain, { burns, menu: loadMenu() });
  console.log(`sha256 ${r.hash.slice(2)}`);
  for (const e of r.errors) console.log(`FAIL ${e}`);
  if (r.errors.length) return 1;
  const t = r.log!.totals;
  console.log(
    `OK ${r.log!.date}: ${t.blocks} blocks, ${t.keys} keys, ${t.shares} shares checked` +
      (chain ? ', receipt matches' : ' (receipt not checked)') +
      (burns ? `, all ${burns.length} burns of the day on chain listed` : ''),
  );
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error(`verify: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}
