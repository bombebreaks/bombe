// SPDX-License-Identifier: AGPL-3.0-only
// The checks behind a day log, with no Node APIs, so one code runs in the command-line checker (verify.ts) and in
// the site's in-browser checker. Given a published log it recomputes the log's hash and compares it with the
// receipt read from Robinhood Chain, and re-checks every share on its own, without the engine: each share key must
// lie in the block the public order gives for its step and hash to S zero bits. Given the day's Picked events read
// from chain, it also checks that the log lists every burn of that day, and nothing else.

import { getPublicKey } from '@noble/secp256k1';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { blockBits, canonicalJson, dayDate, FORMAT, logHash, orderBits, shareBits, utcDay } from './daylog.ts';
import type { DayLog } from './daylog.ts';
import { tally } from './picks/tally.ts';
import type { Burn, DayPick, Menu } from './picks/tally.ts';

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

// The block order of engine/crates/bombe-search/src/order.rs, version 1: an 8-round balanced
// Feistel network over 2h bits (h = ceil(bits/2)) with SHA-256 round functions keyed by the
// public seed, and cycle walking down to [0, 2^bits).
const ROUNDS = 8;

export function blockOrder(seed: string, bits: number): (step: bigint) => bigint {
  if (!Number.isInteger(bits) || bits < 0 || bits > 63) throw new Error(`order width ${bits} is outside 0..63`);
  const half = Math.ceil(bits / 2);
  const len = 1n << BigInt(bits);
  const keys = Array.from({ length: ROUNDS }, (_, r) => sha256(cat(utf8('bombe/block-order/v1'), Uint8Array.of(r), utf8(seed))));
  const x4 = new Uint8Array(4);
  const xv = new DataView(x4.buffer);
  const round = (r: number, x: number): number => {
    xv.setUint32(0, x, true);
    const h = sha256(cat(keys[r]!, x4));
    return new DataView(h.buffer, h.byteOffset, 4).getUint32(0, true) % 2 ** half;
  };
  const encrypt = (v: bigint): bigint => {
    let l = Number(v >> BigInt(half));
    let r = Number(v & ((1n << BigInt(half)) - 1n));
    for (let k = 0; k < ROUNDS; k++) [l, r] = [r, (l ^ round(k, r)) >>> 0];
    return (BigInt(l) << BigInt(half)) | BigInt(r);
  };
  return (step) => {
    if (step < 0n || step >= len) throw new Error(`step ${step} is past the last block`);
    if (bits === 0) return 0n;
    let v = step;
    do v = encrypt(v);
    while (v >= len);
    return v;
  };
}

export function hash160(key: bigint): Uint8Array {
  return ripemd160(sha256(getPublicKey(hexToBytes(key.toString(16).padStart(64, '0')), true)));
}

export function leadingZeroBits(h: Uint8Array): number {
  let n = 0;
  for (const b of h) {
    if (b === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(b) - 24;
  }
  return n;
}

export interface OnChainReceipt {
  logHash: `0x${string}`;
  keysChecked: bigint;
  shares: number;
}

/** The parts of a check, one line each where the site shows them. */
export type Part = 'file' | 'receipt' | 'blocks' | 'shares' | 'picks' | 'burns';

export interface Check {
  hash: `0x${string}`;
  errors: string[];
  /** The same errors, each with the part it belongs to. */
  issues: { part: Part; message: string }[];
  /** The parts checked all the way through. A part with no issue that is not listed was not checked, or not fully:
   * a reader must not call it passed. */
  checked: Part[];
  log?: DayLog;
}

export interface CheckOptions {
  /** The day the receipt and the burns were read for: the log must be that day's. Without it a receipt that
   * holds another day's hash would pass for this day. */
  day?: number;
  /** The day's Picked events as read from chain: the log must list exactly these. */
  burns?: Burn[] | null;
  /** The pick menu (agent/src/picks/menu.json): a pick of its version must carry its entry's exact wording. */
  menu?: Menu | null;
  /** Called while the shares are checked, the slow part. */
  progress?: (done: number, total: number) => void;
}

type Fail = (part: Part, message: string) => void;

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** A value quoted in a message, cut short: a forged file can carry megabytes in one field. */
const q = (v: unknown, n = 80): string => {
  let s: string;
  try {
    s = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
  } catch {
    s = '(unreadable)';
  }
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** Every check that needs only the file; pass the on-chain receipt (and the day's burns) to compare those as well. */
export function verifyDayLog(bytes: Uint8Array, chain?: OnChainReceipt | null, opts: CheckOptions = {}): Check {
  const hash = logHash(bytes);
  const errors: string[] = [];
  const issues: Check['issues'] = [];
  const checked = new Set<Part>();
  const fail: Fail = (part, message) => {
    errors.push(message);
    issues.push({ part, message });
  };
  const done = (log?: DayLog): Check => ({ hash, errors, issues, checked: [...checked], ...(log === undefined ? {} : { log }) });
  // The receipt's hash needs only the bytes: compared before anything is parsed, so no file, however broken,
  // gets past it.
  if (chain === null) fail('receipt', `no receipt on chain for day ${opts.day ?? 'of this log'}`);
  else if (chain && chain.logHash.toLowerCase() !== hash) fail('receipt', `hash ${hash} does not match the receipt's ${chain.logHash}`);
  let log: DayLog;
  try {
    log = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as DayLog;
  } catch (e) {
    fail('file', `not a day log: ${q((e as Error).message, 160)}`);
    return done();
  }
  // A forged file can be any JSON at all; a shape the checks cannot walk (a number past 1e308, nesting
  // deeper than the stack) is a failed check, not a crash.
  try {
    // Only the canonical bytes are a day log: a reformatted copy, a byte-order mark, or a duplicate
    // key that JSON.parse would silently resolve is not the file the receipt points at.
    if (!sameBytes(utf8(canonicalJson(log)), bytes)) fail('file', 'the file is not in canonical form');
    if (log === null || typeof log !== 'object' || Array.isArray(log)) {
      fail('file', 'not a day log: not a JSON object');
      return done(log);
    }
    checkLog(log, chain, fail, opts, checked);
  } catch (e) {
    fail('file', `malformed day log: ${q((e as Error).message, 160)}`);
  }
  return done(log);
}

function checkLog(log: DayLog, chain: OnChainReceipt | null | undefined, fail: Fail, opts: CheckOptions, checked: Set<Part>): void {
  if (opts.day !== undefined && log.day !== opts.day) fail('file', `this is day ${q(log.day)}'s log, not day ${opts.day}'s, whose receipt and burns were read`);
  if (chain) {
    if (String(chain.keysChecked) !== String(log.totals?.keys)) fail('receipt', `receipt says ${chain.keysChecked} keys, the log ${q(log.totals?.keys)}`);
    if (chain.shares !== log.totals?.shares) fail('receipt', `receipt says ${chain.shares} shares, the log ${q(log.totals?.shares)}`);
    checked.add('receipt');
  }

  if (log.format !== FORMAT) fail('file', `unknown format ${q(log.format)}`);
  if (!Number.isSafeInteger(log.day) || log.date !== dayDate(log.day)) fail('file', `date ${q(log.date)} is not day ${q(log.day)}`);
  const n = log.puzzle;
  if (!Number.isInteger(n) || n < 1 || n > 104) {
    fail('file', `puzzle ${q(n)} is outside 1..104`);
    return;
  }
  if (typeof log.seed !== 'string') fail('file', 'the seed is not a string');
  const B = blockBits(n);
  const S = shareBits(B);
  if (log.block_bits !== B || log.share_bits !== S) fail('file', `B ${q(log.block_bits)}, S ${q(log.share_bits)} are not #${n}'s (B ${B}, S ${S})`);
  checked.add('file');

  if (!Array.isArray(log.blocks)) {
    fail('blocks', 'the blocks are not a list');
    return;
  }
  const order = blockOrder(String(log.seed), orderBits(n));
  const steps = 1n << BigInt(orderBits(n));
  const rangeStart = 1n << BigInt(n - 1);
  const size = 1n << BigInt(B);
  const blocks = log.blocks;
  const total = blocks.reduce((a, b) => a + (Array.isArray(b?.shares) ? b.shares.length : 0), 0);
  const seen = new Set<number>();
  let keys = 0;
  let done = 0;
  // A block skipped below never has its shares looked at: then neither part counts as checked.
  let skipped = false;
  for (const b of blocks) {
    const at = `step ${q(b.step)}`;
    if (!Number.isSafeInteger(b.step) || !Number.isSafeInteger(b.block) || b.step < 0 || BigInt(b.step) >= steps) {
      fail('blocks', `${at}: step or block is not an index of the order`);
      skipped = true;
      continue;
    }
    if (order(BigInt(b.step)) !== BigInt(b.block)) {
      fail('blocks', `${at}: block ${b.block} is not the block the order gives for this step`);
      skipped = true;
      continue;
    }
    if (seen.has(b.block)) fail('blocks', `${at}: block ${b.block} is listed twice`);
    seen.add(b.block);
    if (b.keys !== Number(size)) fail('blocks', `${at}: ${q(b.keys)} keys, a block has ${size}`);
    // Numbers only: a string or a null would add up to some time inside the day.
    if (typeof b.started_unix !== 'number' || typeof b.seconds !== 'number' || !Number.isFinite(b.started_unix + b.seconds) || b.seconds < 0 || utcDay(b.started_unix + b.seconds) !== log.day) {
      fail('blocks', `${at}: finished outside day ${log.day}`);
    }
    keys += b.keys;
    const first = rangeStart + BigInt(b.block) * size;
    let prev = -1n;
    for (const s of b.shares) {
      if (++done % 32 === 0) opts.progress?.(done, total);
      if (typeof s !== 'string' || !/^[0-9a-f]{64}$/.test(s)) {
        fail('shares', `${at}: share ${q(s)} is not 64 hex digits`);
        continue;
      }
      const k = BigInt(`0x${s}`);
      if (k < first || k >= first + size) fail('shares', `${at}: share ${s} is outside the block`);
      else if (k <= prev) fail('shares', `${at}: share ${s} is out of order or listed twice`);
      else if (leadingZeroBits(hash160(k)) < S) fail('shares', `${at}: share ${s} has fewer than ${S} leading zero bits`);
      prev = k > prev ? k : prev;
    }
  }
  opts.progress?.(total, total);
  const t = log.totals ?? ({} as DayLog['totals']);
  if (t.blocks !== blocks.length || t.keys !== keys) fail('blocks', `totals (${q(t.blocks)} blocks, ${q(t.keys)} keys) are not the blocks' (${blocks.length}, ${keys})`);
  const listed = blocks.reduce((a, b) => a + b.shares.length, 0);
  if (t.shares !== listed || t.work_estimate !== listed * 2 ** S) fail('shares', `share totals (${q(t.shares)}, ${q(t.work_estimate)}) are not the blocks' (${listed}, ${listed * 2 ** S})`);
  if (!skipped) {
    checked.add('blocks');
    checked.add('shares');
  }
  if (checkPicks(log, fail, opts.menu ?? null)) {
    checked.add('picks');
    if (opts.burns) {
      checkBurns(log.burns as Burn[], opts.burns, opts.day ?? log.day, fail);
      checked.add('burns');
    }
  }
}

const hex = (n: number) => new RegExp(`^0x[0-9a-fA-F]{${n}}$`);
// What dayPick writes, and nothing else.
const PICK_KEYS = 'burned,burners,date,day,kind,menu_version,option,task,title';

/** The pick a log credits must be the one its own burns give: anyone can redo the tally. With the menu, a pick of the
 * menu's version must also carry that entry's exact wording, the words the agent was given. False when the burns are
 * not a well-formed list, so there is nothing to compare with the chain. */
function checkPicks(log: DayLog, fail: Fail, menu: Menu | null): boolean {
  if (!Array.isArray(log.burns) || !Array.isArray(log.picks)) {
    fail('picks', 'burns and picks are not lists');
    return false;
  }
  const burns = log.burns as Burn[];
  let prev: Burn | null = null;
  for (const b of burns) {
    const ok = b !== null && typeof b === 'object' && hex(40).test(b.burner) && Number.isInteger(b.option) && b.option >= 0 && b.option <= 0xffffffff &&
      /^[1-9][0-9]*$/.test(b.amount) && hex(64).test(b.ref) && Number.isSafeInteger(b.block) && Number.isSafeInteger(b.log_index) && hex(64).test(b.tx);
    if (!ok) {
      fail('picks', `burn ${q(b)} is malformed`);
      return false;
    }
    // Chain order, each event once: a burn listed twice would count twice in the tally.
    if (prev && (b.block < prev.block || (b.block === prev.block && b.log_index <= prev.log_index))) {
      fail('picks', `burn at block ${b.block} log ${b.log_index} is out of order or listed twice`);
      return false;
    }
    prev = b;
  }
  const t = tally(burns);
  const want = t ? [{ day: log.day + 1, date: dayDate(log.day + 1), option: t.option, burned: String(t.burned), burners: t.burners.map((b) => ({ address: b.address, amount: String(b.amount) })) }] : [];
  const got = (log.picks as DayPick[]).map((p) => ({ day: p?.day, date: p?.date, option: p?.option, burned: p?.burned, burners: p?.burners }));
  if (canonicalJson(got) !== canonicalJson(want)) fail('picks', `picks ${q(canonicalJson(got), 200)} are not what the day's burns give: ${q(canonicalJson(want), 200)}`);
  if (menu) {
    for (const p of log.picks as DayPick[]) {
      if (p === null || typeof p !== 'object' || Object.keys(p).sort().join(',') !== PICK_KEYS) {
        fail('picks', `the pick is not what a pick holds: ${q(p)}`);
        continue;
      }
      if (!Number.isSafeInteger(p.menu_version) || p.menu_version < 1 || p.menu_version > menu.version) {
        fail('picks', `menu version ${q(p.menu_version)} is not one there has been (the menu is at version ${menu.version})`);
        continue;
      }
      // An older version's wording is in the repository's history, not in this menu: only the current one is compared.
      const o = menu.options.find((x) => x.id === p.option);
      if (p.menu_version === menu.version && (!o || o.kind !== p.kind || o.title !== p.title || o.task !== p.task)) {
        fail('picks', `the pick's wording is not menu version ${menu.version}'s for option ${q(p.option)}`);
      }
    }
  }
  return true;
}

/** The log must list every Picked event of its day just as the chain has it, and nothing else: a burn left out
 * would lose its vote, and one added would be a vote nobody cast. `chain` is that day's events. */
function checkBurns(listed: Burn[], chain: Burn[], day: number, fail: Fail): void {
  const key = (b: Burn): string => `${b.block}:${b.log_index}`;
  const body = (b: Burn): string => [b.burner, b.option, b.amount, b.ref, b.block, b.log_index, b.tx].join(' ').toLowerCase();
  const inLog = new Map(listed.map((b) => [key(b), body(b)]));
  const onChain = new Map(chain.map((b) => [key(b), body(b)]));
  const missing = [...onChain.keys()].filter((k) => !inLog.has(k)).length;
  const extra = [...inLog.keys()].filter((k) => !onChain.has(k)).length;
  const differ = [...onChain].filter(([k, v]) => inLog.has(k) && inLog.get(k) !== v).length;
  const n = (c: number, one: string, many: string): string => `${c} ${c === 1 ? one : many}`;
  if (missing) fail('burns', `${n(missing, 'burn', 'burns')} of day ${day} on chain missing from the log`);
  if (extra) fail('burns', `${n(extra, 'burn', 'burns')} in the log not on chain`);
  if (differ) fail('burns', `${n(differ, 'burn', 'burns')} in the log unlike the event on chain`);
}
