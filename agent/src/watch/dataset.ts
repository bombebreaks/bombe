// SPDX-License-Identifier: AGPL-3.0-only
// The Patoshi set: which blocks Satoshi Watch watches, where that list comes from, and the checks
// that the list in the repo is the published one and says what the site says about it.
// Usage: node src/watch/dataset.ts [--upstream findPatoshiMiningStreaks.php]

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DATA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'patoshi');

// First block timestamped in 2010 and in 2011 (Esplora block headers, read 29 Nov 2026).
export const FIRST_2010 = 32490;
export const FIRST_2011 = 100410;
export const COINBASE_SATS = 50 * 1e8;

export interface Source {
  upstream: { url: string; commit: string; sha256: string };
  retrieved: string;
  heights_file: string;
  heights_sha256: string;
  count: number;
}

export const sha256 = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');

/** One height per line, ascending, nothing else: a stray character is an error, not a skip. */
export function parseHeights(text: string): number[] {
  if (!/^(\d+\n)+$/.test(text)) throw new Error('heights file is not one number per line');
  const h = text.trimEnd().split('\n').map(Number);
  for (let i = 1; i < h.length; i++) if (h[i] <= h[i - 1]) throw new Error(`heights not ascending at ${h[i]}`);
  return h;
}

/** The list as it appears in the upstream PHP file. */
export function heightsFromUpstream(php: string): number[] {
  const m = /\$patoshiBlocks = array\(([\d,\s]*)\);/.exec(php);
  if (!m) throw new Error('no $patoshiBlocks array in the upstream file');
  return m[1].split(',').map((s) => Number(s.trim()));
}

export interface DatasetStats {
  count: number;
  first: number;
  last: number;
  in2009: number;
  in2010: number;
  btc: number;
}

export function loadDataset(dir = DATA_DIR): { source: Source; heights: number[]; stats: DatasetStats } {
  const source = JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8')) as Source;
  const bytes = readFileSync(join(dir, source.heights_file));
  if (sha256(bytes) !== source.heights_sha256) throw new Error(`${source.heights_file} does not match its recorded SHA-256`);
  const heights = parseHeights(bytes.toString('utf8'));
  if (heights.length !== source.count) throw new Error(`${heights.length} heights, source.json says ${source.count}`);
  const stats = statsOf(heights);
  // What the site says: about 22,000 blocks, all mined in 2009 and 2010, about 1.1M BTC.
  if (stats.count < 21_000 || stats.count > 23_000) throw new Error(`${stats.count} blocks is not about 22,000`);
  if (stats.first < 1 || stats.last >= FIRST_2011) throw new Error(`heights ${stats.first}..${stats.last} leave 2009-2010`);
  if (Math.round(stats.btc / 1e5) !== 11) throw new Error(`${stats.btc} BTC is not about 1.1M`);
  return { source, heights, stats };
}

export function statsOf(h: number[]): DatasetStats {
  const in2009 = h.filter((x) => x < FIRST_2010).length;
  return {
    count: h.length,
    first: h[0],
    last: h[h.length - 1],
    in2009,
    in2010: h.filter((x) => x >= FIRST_2010 && x < FIRST_2011).length,
    btc: (h.length * COINBASE_SATS) / 1e8,
  };
}

function main(argv: string[]): void {
  const { source, stats } = loadDataset();
  const i = argv.indexOf('--upstream');
  if (i >= 0) {
    const php = readFileSync(argv[i + 1] ?? '');
    if (sha256(php) !== source.upstream.sha256) throw new Error('the upstream file is not the one recorded in source.json');
    const want = readFileSync(join(DATA_DIR, source.heights_file), 'utf8');
    if (heightsFromUpstream(php.toString('utf8')).map((x) => `${x}\n`).join('') !== want) throw new Error('heights.txt is not the upstream list');
    console.log('upstream file and heights.txt agree');
  }
  const pct = (n: number) => ((100 * n) / stats.count).toFixed(1);
  console.log(`${stats.count} blocks, heights ${stats.first}..${stats.last}`);
  console.log(`2009: ${stats.in2009} (${pct(stats.in2009)}%), 2010: ${stats.in2010} (${pct(stats.in2010)}%)`);
  console.log(`${stats.btc.toLocaleString('en-US')} BTC at 50 BTC per coinbase`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`dataset: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
