// SPDX-License-Identifier: AGPL-3.0-only
// Posts a day's receipt to BombeReceipts from the agent wallet. The key comes only from
// BOMBE_AGENT_KEY and never appears in output: every error that leaves here is redacted.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const receiptsAbi = parseAbi([
  'function post(uint32 day, bytes32 logHash, uint64 keysChecked, uint32 shares)',
  'function receipt(uint32 day) view returns (bytes32 logHash, uint64 keysChecked, uint32 shares, uint64 postedAt)',
  'function agent() view returns (address)',
  'event Receipt(uint32 indexed day, bytes32 logHash, uint64 keysChecked, uint32 shares)',
  // So a revert reads as its name (AlreadyPosted, NotAgent) instead of a bare selector.
  'error NotAgent()',
  'error EmptyHash()',
  'error AlreadyPosted(uint32 day)',
]);

export const ROBINHOOD_CHAIN_ID = 4663;
// A dropped transaction must end the run for the owner to look at, not hang it.
const WAIT_MS = 300_000;

/** A HOLD is a file: the runner creates it when the engine exits 42, and nothing ever removes it but the owner. */
export const holdIsSet = (holdFile: string): boolean => existsSync(holdFile);

export interface ReceiptRecord {
  day: number;
  logHash: `0x${string}`;
  keysChecked: string;
  shares: number;
  chainId: number;
  contract: `0x${string}`;
  tx: `0x${string}` | null;
  status: 'pending' | 'posted';
  block?: string;
}

export interface PostOptions {
  rpcUrl: string;
  chainId: number;
  contract: `0x${string}`;
  day: number;
  logHash: `0x${string}`;
  keysChecked: number;
  shares: number;
  holdFile: string;
  /** Where the transaction hash is kept; also what stops a second post of the same day. */
  recordFile: string;
  /** Overrides process.env.BOMBE_AGENT_KEY (tests). */
  agentKey?: string;
}

export function redact(e: unknown, secret: string | undefined): Error {
  let msg = e instanceof Error ? e.message : String(e);
  if (secret) {
    const bare = secret.replace(/^0x/i, '');
    for (const s of [secret, bare]) if (s.length >= 16) msg = msg.split(s).join('<redacted>');
  }
  return new Error(msg);
}

const writeRecord = (path: string, r: ReceiptRecord): void => {
  // Write then rename, so a crash never leaves a half record that hides a sent transaction.
  writeFileSync(`${path}.tmp`, `${JSON.stringify(r, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
};

/**
 * Posts the receipt once. If a record shows a transaction already sent, it waits for that one
 * instead of sending another; if the chain already holds this day with the same hash, it only
 * writes the record; a different hash on chain is an error (a day can never be rewritten).
 */
export async function postReceipt(o: PostOptions): Promise<ReceiptRecord> {
  if (holdIsSet(o.holdFile)) throw new Error('HOLD is set: no receipt');
  const key = o.agentKey ?? process.env.BOMBE_AGENT_KEY;
  try {
    return await post(o, key);
  } catch (e) {
    throw redact(e, key);
  }
}

async function post(o: PostOptions, key: string | undefined): Promise<ReceiptRecord> {
  const chain = defineChain({
    id: o.chainId,
    name: o.chainId === ROBINHOOD_CHAIN_ID ? 'Robinhood Chain' : `chain ${o.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [o.rpcUrl] } },
  });
  const pub = createPublicClient({ chain, transport: http(o.rpcUrl), pollingInterval: 500 });
  const rpcChain = await pub.getChainId();
  if (rpcChain !== o.chainId) throw new Error(`the RPC serves chain ${rpcChain}, expected ${o.chainId}`);

  let rec: ReceiptRecord = {
    day: o.day,
    logHash: o.logHash,
    keysChecked: String(o.keysChecked),
    shares: o.shares,
    chainId: o.chainId,
    contract: o.contract,
    tx: null,
    status: 'pending',
  };

  if (existsSync(o.recordFile)) {
    const old = JSON.parse(readFileSync(o.recordFile, 'utf8')) as ReceiptRecord;
    if (old.day !== o.day || old.logHash !== o.logHash) throw new Error(`${o.recordFile} holds a different receipt`);
    if (old.status === 'posted') return old;
    rec = old;
  }

  const [onHash] = await pub.readContract({ address: o.contract, abi: receiptsAbi, functionName: 'receipt', args: [o.day] });
  if (!/^0x0{64}$/.test(onHash)) {
    if (onHash.toLowerCase() !== o.logHash.toLowerCase()) throw new Error(`day ${o.day} is already on chain with another hash`);
    if (rec.tx) {
      const r = await pub.waitForTransactionReceipt({ hash: rec.tx, timeout: WAIT_MS });
      rec.block = String(r.blockNumber);
    }
    rec.status = 'posted';
    writeRecord(o.recordFile, rec);
    return rec;
  }
  if (rec.tx) {
    // Sent before but not on chain yet: wait for it rather than risk a second transaction.
    const r = await pub.waitForTransactionReceipt({ hash: rec.tx, timeout: WAIT_MS });
    if (r.status !== 'success') throw new Error(`receipt transaction ${rec.tx} reverted`);
    rec.block = String(r.blockNumber);
    rec.status = 'posted';
    writeRecord(o.recordFile, rec);
    return rec;
  }

  if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error('BOMBE_AGENT_KEY is missing or not a 32-byte hex key');
  const account = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as `0x${string}`);
  const wallet = createWalletClient({ account, chain, transport: http(o.rpcUrl) });
  const args = [o.day, o.logHash, BigInt(o.keysChecked), o.shares] as const;
  // Simulate first: a revert (wrong agent, day taken) costs nothing and says why.
  const { request } = await pub.simulateContract({ account, address: o.contract, abi: receiptsAbi, functionName: 'post', args });
  if (holdIsSet(o.holdFile)) throw new Error('HOLD is set: no receipt');
  rec.tx = await wallet.writeContract(request);
  writeRecord(o.recordFile, rec);
  const r = await pub.waitForTransactionReceipt({ hash: rec.tx, timeout: WAIT_MS });
  if (r.status !== 'success') throw new Error(`receipt transaction ${rec.tx} reverted`);
  rec.block = String(r.blockNumber);
  rec.status = 'posted';
  writeRecord(o.recordFile, rec);
  return rec;
}
