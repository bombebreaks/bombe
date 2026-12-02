// SPDX-License-Identifier: AGPL-3.0-only
// The day log: everything Bombe searched in one UTC day, as one canonical JSON file. The receipt
// on chain is the SHA-256 of this file's bytes, so `sha256sum` alone checks it. No Node APIs here:
// the site's in-browser checker (check.ts) runs this same code.

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/** One line of the engine's ledger (engine/crates/bombe-search/src/ledger.rs). */
export interface LedgerLine {
  puzzle: number;
  seed: string;
  step: number;
  block: number;
  block_bits: number;
  keys: number;
  share_bits: number;
  shares: string[];
  started_unix: number;
  seconds: number;
  backend: string;
  engine: string;
}

export interface DayBlock {
  step: number;
  block: number;
  keys: number;
  shares: string[];
  started_unix: number;
  seconds: number;
  backend: string;
  engine: string;
}

export interface DayLog {
  format: 'bombe/day-log/v1';
  day: number;
  date: string;
  puzzle: number;
  seed: string;
  block_bits: number;
  share_bits: number;
  engines: string[];
  blocks: DayBlock[];
  totals: { blocks: number; keys: number; shares: number; work_estimate: number };
  // Written by the experiment loop; null on a day without one.
  experiment: unknown;
  // Every Picked event of the day (picks/indexer.ts), and the pick those burns set for the next
  // day with its burners credited (picks/tally.ts): at most one entry. Empty without BombePicks.
  burns: unknown[];
  picks: unknown[];
  // Satoshi Watch's day (watch/watcher.ts watchDay): blocks checked, last height, any alarm.
  // Absent, not null, on a controller without the watcher, so earlier logs keep their bytes.
  watch?: unknown;
  // The boost's day (boost/boost.ts boostDay): every volume reading, every start, end and
  // refusal. Absent on a controller that has never run the boost, like watch.
  boost?: unknown;
}

export const FORMAT = 'bombe/day-log/v1';
export const DAY_SECONDS = 86400;

// Same parameters as engine/crates/bombe-search/src/lib.rs; a change there changes every ledger.
export const blockBits = (n: number): number => Math.min(40, n - 1);
export const shareBits = (b: number): number => Math.max(0, b - 4);
export const orderBits = (n: number): number => n - 1 - blockBits(n);

export const utcDay = (unix: number): number => Math.floor(unix / DAY_SECONDS);
export const dayDate = (day: number): string => new Date(day * DAY_SECONDS * 1000).toISOString().slice(0, 10);
export function dateDay(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`not a YYYY-MM-DD date: ${date}`);
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms) || dayDate(ms / 1000 / DAY_SECONDS) !== date) throw new Error(`not a date: ${date}`);
  return ms / 1000 / DAY_SECONDS;
}

/**
 * Parses ledger text. A last line without its newline is a write the engine had not finished
 * when the file was copied, so it is left for the next pull; any other bad line is an error,
 * since silently dropping one would drop proven work or hide a forged line.
 */
export function parseLedger(text: string): LedgerLine[] {
  const parts = text.split('\n');
  parts.pop(); // after the last '\n': empty, or a torn line
  return parts
    .map((l, i) => [l, i] as const)
    .filter(([l]) => l.trim() !== '')
    .map(([l, i]) => {
      try {
        return JSON.parse(l) as LedgerLine;
      } catch (e) {
        throw new Error(`ledger line ${i + 1}: ${(e as Error).message}`);
      }
    });
}

/** Sorted keys, no whitespace, UTF-8: one byte string per value, so the hash is reproducible. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`not a finite number: ${v}`);
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  throw new Error(`cannot serialize a ${typeof v}`);
}

export const serializeDayLog = (log: DayLog): Uint8Array => new TextEncoder().encode(canonicalJson(log));
export const logHash = (bytes: Uint8Array): `0x${string}` => `0x${bytesToHex(sha256(bytes))}`;

const safe = (n: number, what: string): number => {
  // JSON numbers above 2^53 lose digits in every JS reader, so the log must never need one.
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${what} is not a safe integer: ${n}`);
  return n;
};

export interface BuildOptions {
  lines: LedgerLine[];
  day: number;
  puzzle: number;
  seed: string;
  experiment?: unknown;
  burns?: unknown[];
  picks?: unknown[];
  watch?: unknown;
  boost?: unknown;
}

/**
 * The log of UTC day `day`: every block of (puzzle, seed) whose first finished run ended in that
 * day. A block re-run later (a fresh instance that lost its ledger) is not new coverage and is
 * left out wherever its repeat lands.
 */
export function buildDayLog(o: BuildOptions): DayLog {
  const B = blockBits(o.puzzle);
  const S = shareBits(B);
  const firstRun = new Map<number, LedgerLine>();
  for (const l of o.lines) {
    if (l.puzzle !== o.puzzle || l.seed !== o.seed) continue;
    if (l.block_bits !== B || l.share_bits !== S || l.keys !== 2 ** B) {
      throw new Error(`ledger step ${l.step}: parameters are not puzzle #${o.puzzle}'s`);
    }
    const prev = firstRun.get(l.step);
    if (!prev || l.started_unix + l.seconds < prev.started_unix + prev.seconds) firstRun.set(l.step, l);
  }
  const blocks: DayBlock[] = [...firstRun.values()]
    .filter((l) => utcDay(l.started_unix + l.seconds) === o.day)
    .sort((a, b) => a.step - b.step)
    .map((l) => ({
      step: safe(l.step, 'step'),
      block: safe(l.block, 'block'),
      keys: l.keys,
      shares: [...l.shares],
      started_unix: l.started_unix,
      seconds: l.seconds,
      backend: l.backend,
      engine: l.engine,
    }));
  const shares = blocks.reduce((s, b) => s + b.shares.length, 0);
  return {
    format: FORMAT,
    day: o.day,
    date: dayDate(o.day),
    puzzle: o.puzzle,
    seed: o.seed,
    block_bits: B,
    share_bits: S,
    engines: [...new Set(blocks.map((b) => b.engine))].sort(),
    blocks,
    totals: {
      blocks: blocks.length,
      keys: safe(blocks.reduce((s, b) => s + b.keys, 0), 'keys'),
      shares,
      work_estimate: safe(shares * 2 ** S, 'work estimate'),
    },
    experiment: o.experiment ?? null,
    burns: o.burns ?? [],
    picks: o.picks ?? [],
    ...(o.watch ? { watch: o.watch } : {}),
    ...(o.boost ? { boost: o.boost } : {}),
  };
}
