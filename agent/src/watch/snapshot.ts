// SPDX-License-Identifier: AGPL-3.0-only
// The unspent snapshot: for every Patoshi block, its coinbase outputs and whether each one has
// ever been spent. Three Esplora calls per block, about 66,000 in all, so it runs on the
// controller, slowly, and resumes where it stopped. The watcher watches the unspent outputs it
// lists, from the tip height recorded when the job first started.
// Usage: node src/watch/snapshot.ts --out <file.jsonl> [--only 9,170] [--limit N] [--delay-ms 3000]
//        node src/watch/snapshot.ts --summary <file.jsonl>

import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isP2pk, parseBlock } from './block.ts';
import { loadDataset } from './dataset.ts';
import { esplora, sleep, tipHeight } from './esplora.ts';
import type { Esplora } from './esplora.ts';

export interface SnapOut {
  vout: number;
  sats: number;
  p2pk: boolean;
  /** Null while unspent; height is null for a spend still in the mempool. */
  spent: null | { txid: string; vin: number; height: number | null };
}
export interface SnapLine {
  height: number;
  hash: string;
  time: number;
  txid: string;
  outs: SnapOut[];
}

const END_2010 = Date.UTC(2011, 0, 1) / 1000;
const isHash = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

export async function snapshotBlock(api: Esplora, height: number): Promise<SnapLine> {
  const hash = await api.hash(`/block-height/${height}`);
  const block = parseBlock(await api.bytes(`/block/${hash}/raw`), hash);
  if (block.header.time >= END_2010) throw new Error(`block ${height} is not from 2009-2010`);
  const cb = block.txs[0];
  const spends = await api.json(`/tx/${cb.txid}/outspends`);
  if (!Array.isArray(spends) || spends.length !== cb.outputs.length) throw new Error(`block ${height}: outspends do not fit the coinbase`);
  const outs = cb.outputs.map((o, vout): SnapOut => {
    const s = spends[vout] as { spent?: unknown; txid?: unknown; vin?: unknown; status?: { confirmed?: unknown; block_height?: unknown } };
    if (typeof s?.spent !== 'boolean') throw new Error(`block ${height}: outspend ${vout} has no spent flag`);
    let spent: SnapOut['spent'] = null;
    if (s.spent) {
      if (!isHash(s.txid) || !Number.isInteger(s.vin)) throw new Error(`block ${height}: outspend ${vout} names no spending tx`);
      const h = s.status?.confirmed === true && Number.isInteger(s.status.block_height) ? (s.status.block_height as number) : null;
      spent = { txid: s.txid, vin: s.vin as number, height: h };
    }
    return { vout, sats: o.sats, p2pk: isP2pk(o.script), spent };
  });
  return { height, hash, time: block.header.time, txid: cb.txid, outs };
}

/** Complete lines only: a torn last line is a write that was cut off. */
export function readSnapshot(text: string): SnapLine[] {
  const parts = text.split('\n');
  parts.pop();
  return parts.filter((l) => l !== '').map((l) => JSON.parse(l) as SnapLine);
}

export interface SnapshotMeta {
  format: 'bombe/patoshi-snapshot/v1';
  started_unix: number;
  /** The watcher starts at the block after this one, so nothing spent during the job is missed. */
  tip_height: number;
  dataset_sha256: string;
}

export interface RunOptions {
  api: Esplora;
  heights: number[];
  out: string;
  datasetSha256: string;
  delayMs?: number;
  limit?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (s: string) => void;
}

export async function runSnapshot(o: RunOptions): Promise<{ added: number; done: number }> {
  mkdirSync(dirname(o.out), { recursive: true });
  const metaFile = `${o.out}.meta.json`;
  if (!existsSync(metaFile)) {
    const meta: SnapshotMeta = {
      format: 'bombe/patoshi-snapshot/v1',
      started_unix: Math.floor((o.now ?? Date.now)() / 1000),
      tip_height: await tipHeight(o.api),
      dataset_sha256: o.datasetSha256,
    };
    writeFileSync(metaFile, `${JSON.stringify(meta)}\n`);
  } else if ((JSON.parse(readFileSync(metaFile, 'utf8')) as SnapshotMeta).dataset_sha256 !== o.datasetSha256) {
    throw new Error(`${metaFile} was started on another dataset`);
  }
  let text = existsSync(o.out) ? readFileSync(o.out, 'utf8') : '';
  if (text !== '' && !text.endsWith('\n')) {
    truncateSync(o.out, Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1)));
    text = readFileSync(o.out, 'utf8');
  }
  const done = new Set(readSnapshot(text).map((l) => l.height));
  const wait = o.sleep ?? sleep;
  let added = 0;
  for (const h of o.heights) {
    if (done.has(h)) continue;
    if (o.limit !== undefined && added >= o.limit) break;
    const line = await snapshotBlock(o.api, h);
    appendFileSync(o.out, `${JSON.stringify(line)}\n`);
    done.add(h);
    added++;
    if (added % 500 === 0) o.log?.(`${done.size}/${o.heights.length} blocks`);
    await wait(o.delayMs ?? 3000);
  }
  return { added, done: done.size };
}

export interface Summary {
  blocks: number;
  coins: number;
  sats: number;
  notP2pk: number;
  unspentCoins: number;
  unspentSats: number;
  spent: { height: number; txid: string; vout: number; sats: number; by: string; at: number | null }[];
}

export function summarize(lines: SnapLine[]): Summary {
  const s: Summary = { blocks: lines.length, coins: 0, sats: 0, notP2pk: 0, unspentCoins: 0, unspentSats: 0, spent: [] };
  for (const l of lines) {
    for (const o of l.outs) {
      s.coins++;
      s.sats += o.sats;
      if (!o.p2pk) s.notP2pk++;
      if (o.spent) s.spent.push({ height: l.height, txid: l.txid, vout: o.vout, sats: o.sats, by: o.spent.txid, at: o.spent.height });
      else {
        s.unspentCoins++;
        s.unspentSats += o.sats;
      }
    }
  }
  return s;
}

export interface Watched {
  height: number;
  sats: number;
}

/**
 * The outpoints to watch: every coinbase output of the set not spent by block `tipHeight`. The job
 * runs for hours after recording that tip, so a spend it saw in a later block, or still in the
 * mempool, is one the watcher (starting at tipHeight + 1) has yet to read: it must stay watched.
 */
export function watchedFromSnapshot(lines: SnapLine[], tipHeight: number): Map<string, Watched> {
  const m = new Map<string, Watched>();
  for (const l of lines) {
    for (const o of l.outs) {
      if (!o.spent || o.spent.height === null || o.spent.height > tipHeight) m.set(`${l.txid}:${o.vout}`, { height: l.height, sats: o.sats });
    }
  }
  return m;
}

export const btc = (sats: number): string => {
  const frac = String(sats % 1e8).padStart(8, '0').replace(/0+$/, '');
  return `${Math.floor(sats / 1e8).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
};

async function main(argv: string[]): Promise<void> {
  const arg = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const sum = arg('--summary');
  if (sum) {
    const s = summarize(readSnapshot(readFileSync(sum, 'utf8')));
    console.log(`${s.blocks} blocks, ${s.coins} coinbase outputs, ${btc(s.sats)} BTC (${s.notP2pk} not pay-to-pubkey)`);
    console.log(`unspent: ${s.unspentCoins} outputs, ${btc(s.unspentSats)} BTC`);
    for (const x of s.spent) console.log(`spent: block ${x.height} output ${x.vout}, ${btc(x.sats)} BTC, by ${x.by} at height ${x.at ?? 'mempool'}`);
    return;
  }
  const out = arg('--out');
  if (!out) throw new Error('--out <file.jsonl> is required');
  const { heights, source } = loadDataset();
  const only = arg('--only')?.split(',').map(Number);
  if (only?.some((h) => !heights.includes(h))) throw new Error('--only names a height outside the Patoshi set');
  const limit = arg('--limit');
  const r = await runSnapshot({
    api: esplora(),
    heights: only ?? heights,
    out,
    datasetSha256: source.heights_sha256,
    delayMs: Number(arg('--delay-ms') ?? 3000),
    limit: limit === undefined ? undefined : Number(limit),
    log: (s) => console.log(s),
  });
  console.log(`added ${r.added}, ${r.done} of ${(only ?? heights).length} done`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`snapshot: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
