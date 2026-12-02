// SPDX-License-Identifier: AGPL-3.0-only
// Reads one UTC day's Picked events from BombePicks over eth_getLogs. The day is an indexed
// topic, so each daily run asks only for that day's events, in windows the RPC accepts
// (Robinhood Chain: at most 10,000,000 blocks per request), and waits out rate limits.

import { createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import type { Burn } from './tally.ts';

export const PICKED = parseAbiItem('event Picked(address indexed burner, uint32 indexed option, uint256 amount, bytes32 ref, uint32 indexed day)');
export const picksAbi = parseAbi([
  'function pick(uint32 option, uint256 amount, bytes32 ref)',
  'function addOption(uint32 option, bool takesRef)',
  'function retireOption(uint32 option)',
  'function options(uint32) view returns (uint8 status, bool takesRef)',
  'function token() view returns (address)',
  'event Picked(address indexed burner, uint32 indexed option, uint256 amount, bytes32 ref, uint32 indexed day)',
]);

export const MAX_WINDOW = 10_000_000n;

export interface ReadOptions {
  rpcUrl: string;
  chainId: number;
  contract: `0x${string}`;
  /** The block BombePicks was deployed in: no event can be older. */
  fromBlock: bigint;
  day: number;
  window?: bigint;
  /** The site's live tally of today: the day is still open, so its burns may still grow. Never
   * for closing a day, which needs the head past midnight. */
  live?: boolean;
  tries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const rateLimited = (e: unknown): boolean => {
  const err = e as { status?: number; code?: number; message?: string; cause?: unknown };
  if (err?.status === 429 || err?.code === 429) return true;
  if (/\b429\b|too many requests|rate limit/i.test(String(err?.message ?? ''))) return true;
  return err?.cause ? rateLimited(err.cause) : false;
};

// The refusal of a query that matches too many logs, in the wordings public RPCs use (Robinhood Chain: "logs matched
// by query exceeds limit of 10000"). The same rule is in site/src/onchain.ts.
export const TOO_MANY_LOGS = /exceeds limit of \d+|more than \d+ results|response size exceed/i;
const tooManyLogs = (e: unknown): boolean => {
  const err = e as { message?: string; details?: string; cause?: unknown };
  if (TOO_MANY_LOGS.test(`${err?.message ?? ''} ${err?.details ?? ''}`)) return true;
  return err?.cause ? tooManyLogs(err.cause) : false;
};

/** Retries only a rate limit, backing off 1 s, 2 s, 4 s...; any other error ends the run, since a
 * day log closed on a partial read would drop burns for good. */
export async function withRetry<T>(fn: () => Promise<T>, tries = 7, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i + 1 >= tries || !rateLimited(e)) throw e;
      await sleep(1000 * 2 ** i);
    }
  }
}

export async function readBurns(o: ReadOptions): Promise<Burn[]> {
  const retry = <T>(fn: () => Promise<T>) => withRetry(fn, o.tries, o.sleep);
  // retryCount 0: this file owns the retry policy, so a test sees exactly what the RPC sees.
  const client = createPublicClient({ transport: http(o.rpcUrl, { retryCount: 0 }) });
  const chain = await retry(() => client.getChainId());
  if (chain !== o.chainId) throw new Error(`the RPC serves chain ${chain}, expected ${o.chainId}`);
  const head = await retry(() => client.getBlock({ blockTag: 'latest' }));
  // A node that lags behind (a stale replica, a stuck sync) would serve a head still inside day D
  // and silently miss the day's last burns, in a log that is never rewritten. The chain itself
  // must have passed midnight: block timestamps only grow, so no later block can still be day D.
  if (head.number === null || (!o.live && head.timestamp < BigInt(o.day + 1) * 86_400n)) {
    throw new Error(`the RPC's head (block ${head.number}, time ${head.timestamp}) has not reached the end of day ${o.day}`);
  }
  const latest = head.number;
  // A head that far past the deploy block is no real chain's (a thousand windows is decades of
  // blocks): reading up to it would never end.
  if (latest - o.fromBlock > 1000n * MAX_WINDOW) throw new Error(`the RPC's head (block ${latest}) is not a real one`);
  const window = o.window ?? MAX_WINDOW;
  if (window < 1n || window > MAX_WINDOW) throw new Error(`window ${window} is outside 1..${MAX_WINDOW}`);

  // Not strict: a Picked log that cannot be decoded is an error below, never a burn quietly
  // dropped (which a checker would then blame on the log).
  const query = (from: bigint, to: bigint) => retry(() => client.getLogs({ address: o.contract, event: PICKED, args: { day: o.day }, fromBlock: from, toBlock: to, strict: false }));
  // The public RPC also refuses a query that matches more than 10,000 logs, and a day can hold more (a pick can
  // burn 1 base unit): such a range is split in half until each part fits. One block holds far fewer.
  const logsIn = async (from: bigint, to: bigint): Promise<Awaited<ReturnType<typeof query>>> => {
    try {
      return await query(from, to);
    } catch (e) {
      if (from === to || !tooManyLogs(e)) throw e;
      const mid = from + (to - from) / 2n;
      return [...(await logsIn(from, mid)), ...(await logsIn(mid + 1n, to))];
    }
  };
  const burns = new Map<string, Burn>();
  for (let from = o.fromBlock; from <= latest; from += window) {
    const to = from + window - 1n < latest ? from + window - 1n : latest;
    const logs = await logsIn(from, to);
    for (const l of logs) {
      // The RPC is not trusted to have applied the filter.
      if (l.removed || l.address.toLowerCase() !== o.contract.toLowerCase()) continue;
      const a = (l.args ?? {}) as Partial<NonNullable<typeof l.args>>;
      if (a.burner === undefined || a.option === undefined || a.amount === undefined || a.ref === undefined || a.day === undefined || l.blockNumber === null || l.logIndex === null || l.transactionHash === null) {
        throw new Error(`a Picked log at block ${l.blockNumber} could not be read whole: the RPC's answer is broken`);
      }
      if (a.day !== o.day) continue;
      // Keyed by position, so a log served twice is counted once.
      burns.set(`${l.blockNumber}:${l.logIndex}`, {
        burner: a.burner,
        option: a.option,
        amount: String(a.amount),
        ref: a.ref,
        block: Number(l.blockNumber),
        log_index: l.logIndex,
        tx: l.transactionHash,
      });
    }
  }
  return [...burns.values()].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
}
